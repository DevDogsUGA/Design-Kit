/** The app's files behind each item: what it uses, and a hash of each file. */
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DesignKitConfig } from "../core/config";
import { loaderOf, MDX_FILE, withoutQuery } from "../core/imports";
import type { ReExport } from "../core/stories";
import { sha256 } from "../core/transaction";
import type { CommitFiles } from "./commit-files";
import { createItemTheme } from "./item-theme";
import type { ReviewItem } from "./items";
import { createPackageScanner } from "./package-names";
import type { PackageSources } from "./package-sources";
import { createPackageFinder } from "./packages";
import { createPublicFiles } from "./public-files";
import type { MissingFile } from "./repository";
import {
  type Choice,
  createSourceFiles,
  type OpenFiles,
  type Problem,
  STORY_SUFFIX,
  type Target,
} from "./source-files";
import { isMainFile } from "./tag-receivers";
import { createThemeSheetReader } from "./theme-sheets";
import type { TracedTheme } from "./theme-trace";

export interface ItemSources {
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /** Ids of the nearest other items whose files this one imports. */
  uses: string[];
  /**
   * Files of other packages in the repository that are not there. Until someone
   * builds them, `files` is not complete, and nobody can approve the item. Left
   * out when nothing is missing.
   */
  missing?: MissingFile[];
  /**
   * Only for a commit. The packages with a file that a build writes, so `files`
   * has everything that the commit has of them, or what `review.packageSources`
   * names. Left out without one.
   */
  standIns?: string[];
  /**
   * Why `files` is not complete. Without a commit, only an import in Sass or Less
   * can be the reason, and nobody can approve the item. Left out without one.
   */
  problems?: Problem[];
  /**
   * What this version counts, and also the files behind every import of a type,
   * which 0.5.0 counted. An approval from then is compared with both. These are
   * not the hashes of 0.5.0, because it counted no file behind Sass and Less, and
   * none that only runs for an import that names only types. Left out when both
   * are the same, and for a commit.
   */
  withTypes?: Pick<ItemSources, "files" | "missing">;
}

export type SourceItem = Pick<ReviewItem, "id" | "kind" | "file">;

export interface SourceReader {
  /**
   * By item id. Unchanged files come from a cache. `beside` has items that this
   * does not describe. A class that one of them names belongs to it, and counts
   * for no other item.
   */
  read: (
    items: readonly SourceItem[],
    beside?: readonly SourceItem[],
  ) => Promise<Record<string, ItemSources>>;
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

/** What a preview shows and `ItemSources.files` leaves out. Keys as there. */
export interface ShownSources {
  /** By item id. */
  items: Record<
    string,
    {
      /** The style sheets behind the index files of the item. */
      styles: Record<string, string>;
      /**
       * Absolute paths. The browser loads these scripts too, and the item uses
       * no name from them, because it reaches them only through an index file.
       * That holds for the imports that this reader finds. The builder can know
       * more of them.
       */
      leftOut: string[];
    }
  >;
  /**
   * What `.storybook`, the theme and `starts` lead to. The hash of an index file
   * is the one of the names that they use.
   */
  shared: Record<string, string>;
  /**
   * The names that a script takes from a candidate of `leftOut`, as far as this
   * reader finds the import. By the path of the script, then of the candidate.
   * Null is every name.
   */
  takes: Map<string, Map<string, ReadonlySet<string> | null>>;
}

export interface ShownSourceReader {
  /** `starts` has absolute paths of other files that count for every item. */
  readShown: (
    items: readonly SourceItem[],
    starts: readonly string[],
  ) => Promise<ShownSources>;
}

/** Ends the line of each target of `OpenFiles.resolveAll`. */
const IN_BUILD = ["", " in a build"];

/** What the imports of one file lead to. */
interface Reached {
  files: string[];
  /**
   * Everything that a build loads for the imports that it keeps without a name,
   * such as `import { type T }` with `verbatimModuleSyntax`. Those imports only
   * run their file, so no name says which part of it the item needs.
   */
  running: string[];
  /**
   * How each name goes through an index file: the name there, the name in the
   * next file, and that file. A package.json that chooses files has a line for
   * each import that it decides.
   */
  links: [through: string, line: string][];
  /**
   * Index files that an import loads without a name, such as `import "./ui"`.
   * All their exports count, and so does the order in which these run.
   */
  whole: string[];
  missing: MissingFile[];
  /** Names of packages, as in `ItemSources`. */
  standIns: string[];
  /** Files of those packages that count without their imports. */
  quiet: string[];
  problems: Problem[];
  /** True when the file reads the text of a theme file, as with `?raw`. */
  showsTheme: boolean;
  /** Index files that the imports go through, when only some names count. */
  through: string[];
}

/**
 * Follows imports from each item's story through the app, and into other
 * packages of the same Git repository. It stops at packages in node_modules, at
 * files of the app that Git ignores, and at `.storybook`, whose preview file
 * belongs to no component. The preview loads the theme for every item, so each
 * one also gets the parts of the theme that it depends on.
 *
 * With `commit`, it reads the files of a commit that nobody trusts. Then every
 * import has to lead to something: a file of the commit, a package of the
 * trusted checkout, or a package whose built file the commit lacks. The files of
 * `.storybook` and what they import then count for every item, because a
 * decorator or a font there changes how each story looks. The files of `preview`
 * count for every item too, and what they import does not. A public file counts
 * for each item with a file that names its address.
 */
export function createSourceReader({
  appDir,
  config,
  commit,
  preview = [],
  packageSources,
  onNote,
}: {
  appDir: string;
  config: DesignKitConfig;
  commit?: CommitFiles;
  preview?: readonly string[];
  /** For files that the commit lacks, from a commit that someone trusts. */
  packageSources?: PackageSources;
  onNote?: (note: string) => void;
}): SourceReader & PageSourceReader & ShownSourceReader {
  const finder = createPackageFinder(commit);
  const scanner = createPackageScanner(finder, commit?.locate);
  const sourceFiles = createSourceFiles(
    {
      ...{ appDir, config },
      ...(commit && { commit }),
      ...(commit && packageSources && { packageSources }),
      ...(onNote && { onNote }),
    },
    finder,
  );
  const { paths, keyOf, pathInHash, isForNoPreview } = sourceFiles;
  // The studio does not look for them, or approvals from 0.5.0 would end.
  const publicFiles = commit && createPublicFiles(commit, paths.appDir);
  const themeSheets = createThemeSheetReader(sourceFiles);
  const entryOf = ({ file }: SourceItem) => join(paths.appDir, file);
  let scanned = finder.version();
  let last: {
    state: string;
    result: Record<string, ItemSources>;
  } | null = null;
  let lastShown: { state: string; result: ShownSources } | null = null;

  return {
    async read(items, beside = []) {
      const others = beside.filter(({ kind }) => kind !== "docs");
      const entries = items.map(entryOf);
      const opened = await sourceFiles.open([
        ...entries,
        ...others.map(entryOf),
      ]);
      const nameOf = ({ id, kind, file }: SourceItem) =>
        `${id} ${kind} ${file}`;
      const state = [
        ...items.map(nameOf),
        "beside",
        ...others.map(nameOf),
        opened.state,
      ].join("\n");
      if (last?.state === state) return last.result;
      if (scanned !== finder.version()) {
        scanner.clear();
        scanned = finder.version();
      }
      const { storybook } = opened;
      /** Runs once, and only when an item needs it. */
      const describeWithTypes = (isOld: boolean) => {
        let known: Record<string, ItemSources> | null = null;
        return () =>
          (known ??= describeItems(
            items,
            entries,
            { files: opened.files.withTypes(), storybook },
            { others, isOld },
          ));
      };
      const result = describeItems(items, entries, opened, {
        others,
        withTypes: describeWithTypes(false),
        ...(!commit && opened.differs && { before: describeWithTypes(true) }),
      });
      last = { state, result };
      return result;
    },
    async readPages(items, pages) {
      const inApp = (file: string) => join(paths.appDir, file);
      const entries = items.map(entryOf);
      const files = pages.map((page) => page.map(inApp));
      const opened = await sourceFiles.open([...entries, ...files.flat()]);
      let found: PageSources[] = [];
      describeItems(items, entries, opened, {
        forPages: (reach, owners) => {
          found = files.map((page) => {
            const [item = null] = owners(page[0] ?? "") ?? [];
            const ids = [...reach(page)].flatMap((file) => [
              ...(owners(file) ?? []),
            ]);
            const uses = new Set(ids.filter((id) => id !== item));
            return { item, uses: [...uses].sort() };
          });
        },
      });
      return found;
    },
    async readShown(items, starts) {
      const entries = items.map(entryOf);
      const opened = await sourceFiles.open([...entries, ...starts]);
      const state = [
        ...items.map(({ id, kind, file }) => `${id} ${kind} ${file}`),
        "starts",
        ...starts,
        opened.state,
      ].join("\n");
      if (lastShown?.state === state) return lastShown.result;
      let result: ShownSources = { items: {}, shared: {}, takes: new Map() };
      describeItems(items, entries, opened, {
        forShown: { starts, tell: (found) => (result = found) },
      });
      lastShown = { state, result };
      return result;
    },
  };

  function describeItems(
    items: readonly SourceItem[],
    entries: readonly string[],
    { files, storybook }: { files: OpenFiles; storybook: string[] },
    {
      forPages,
      forShown,
      withTypes,
      before,
      isOld = false,
      others = [],
    }: {
      /** Components that own files too, and that this does not describe. */
      others?: readonly SourceItem[];
      /** Asks only about pages, so no item is described. */
      forPages?: (
        reach: (starts: Iterable<string>) => Set<string>,
        owners: (file: string) => Set<string> | undefined,
      ) => void;
      /** Asks only for `ShownSources`. */
      forShown?: {
        starts: readonly string[];
        tell: (shown: ShownSources) => void;
      };
      /** Describes the same items with every import of a type. */
      withTypes?: () => Record<string, ItemSources>;
      /** The same with `isOld`, for `ItemSources.withTypes`. */
      before?: () => Record<string, ItemSources>;
      /** Gives an index file the lines that it had in 0.5.0, and no others. */
      isOld?: boolean;
    } = {},
  ): Record<string, ItemSources> {
    const { load } = files;
    const theme = themeSheets.read(paths.theme, files);
    const themeFiles = new Set(theme.sheets.map(({ file }) => file));
    const reachedFrom = new Map<string, Reached>();
    const stylesOf = new Map<string, Pick<Reached, "files" | "problems">>();
    const runningWith = new Map<string, Set<string>>();
    const owners = findOwners();

    /** The files that an import leads to. Empty for anything else. */
    function filesBehind(specifier: string, from: string): string[] {
      return files
        .resolveAll(specifier, from)
        .flatMap((target) => (target.kind === "file" ? [target.file] : []));
    }

    function findOwners() {
      const byFile = new Map<string, Set<string>>();
      const byStem = new Map<string, Set<string>>();
      const add = (map: typeof byFile, key: string, id: string) =>
        map.set(key, (map.get(key) ?? new Set()).add(id));
      const claims: { id: string; story: string }[] = [];
      for (const item of [...items, ...others]) {
        const { id, kind } = item;
        const story = entryOf(item);
        add(byFile, story, id);
        if (kind === "docs") continue;
        add(byStem, story.replace(STORY_SUFFIX, ""), id);
        claims.push({ id, story });
      }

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
        if (!component) return [];
        const names = component.name === null ? undefined : [component.name];
        return filesBehind(component.specifier, story)
          .flatMap((target) => behind(target, names, ownersOf).files)
          .filter((file) => !ownersOf(file))
          .map((file) => ({ id, file }));
      });
      for (const { id, file } of claimed) add(byFile, file, id);
      return ownersOf;
    }

    /**
     * The files that hold `names` of a module. An index file leads to the
     * files that it exports from, so an import of one component from it does
     * not reach the others. `followsTypes` is true for the search for a type.
     */
    function behind(
      start: string,
      names: readonly string[] | undefined,
      ownersOf: (file: string) => Set<string> | undefined,
      followsTypes = false,
    ): Behind {
      const found = new Set<string>();
      const more = nothingReached();
      const { links } = more;
      const seen = new Set<string>();
      // A loop and not a recursion, because a chain can have thousands of files.
      const queue: Step[] = [{ file: start, wanted: names }];
      for (let step = queue.pop(); step; step = queue.pop()) {
        const { file, wanted, hasNoLine = false } = step;
        const { isIndex = false, reExports = [] } = load(file)?.exports ?? {};
        if (!isIndex || ownersOf(file)) {
          found.add(file);
          continue;
        }
        const values = reExports.filter(
          (entry) => followsTypes || !entry.isType,
        );
        const holdersOf = (name: string) => {
          const named = values.find((entry) => entry.name === name);
          if (named) return [named];
          const hasName = ({ specifier }: ReExport) =>
            filesBehind(specifier, file).some((target) =>
              hasExport(target, name),
            );
          const isType =
            !followsTypes &&
            reExports.some(
              (entry) =>
                entry.isType &&
                (entry.name === name ||
                  (entry.name === null && hasName(entry))),
            );
          const stars = values.filter((entry) => entry.name === null);
          // The answer is the same for a single one, whether it has the name.
          if (stars.length < 2 && !isType) return stars;
          const holders = stars.filter(hasName);
          return holders.length > 0 || isType ? holders : stars;
        };
        if (!wanted) more.whole.push(file);
        for (const name of wanted ?? [null]) {
          const key = `${file}\n${name ?? ""}\n${hasNoLine}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const holders = name === null ? values : holdersOf(name);
          // A name that is gone or only a type needs a line too.
          if (holders.length === 0) links.push([file, `${name}`]);
          if (holders.length === 0 && name !== null && !followsTypes)
            for (const entry of addRunning(start, file, name, ownersOf, more))
              found.add(entry);
          for (const { specifier, name: exported, source } of holders) {
            // `export *` passes the name on.
            const next = exported === null ? name : source;
            const query = specifier.slice(withoutQuery(specifier).length);
            const all = files.resolveAll(specifier, file);
            for (const [place, target] of all.entries()) {
              const path =
                target.kind === "file"
                  ? lineOf(target) + query
                  : (choiceOf(target)?.path ?? specifier);
              if (!hasNoLine)
                links.push([
                  file,
                  `${name ?? exported} ${next} ${path}${IN_BUILD[place]}`,
                ]);
              for (const entry of note(target, more)) found.add(entry);
              if (target.kind !== "file") continue;
              const to = { file: target.file, hasNoLine };
              if (name !== null || next === null) {
                queue.push({
                  ...to,
                  wanted: next === null ? undefined : [next],
                });
                continue;
              }
              // An import without a name runs everything behind this file, and
              // not only what has the names of its exports. The lines of 0.5.0
              // have only those names, so the others give files and no line.
              queue.push({ ...to, hasNoLine: hasNoLine || isOld });
              if (isOld && !hasNoLine) queue.push({ ...to, wanted: [next] });
            }
          }
        }
      }
      return { ...more, files: [...found] };
    }

    /**
     * `index` gives `name` only as a type. The file that declares it can still
     * run, when the import of `start` also loads it for its code. An item that
     * names the type then depends on that file. The line differs from the one of
     * 0.5.0, so an approval ends when the file no longer runs.
     */
    function addRunning(
      start: string,
      index: string,
      name: string,
      ownersOf: (file: string) => Set<string> | undefined,
      into: Behind,
    ): string[] {
      if (!load(index)?.exports.reExports.some((entry) => entry.isType))
        return [];
      const held = behind(index, [name], ownersOf, true);
      const runs = runsWith(start);
      const running = held.files.filter((file) => runs.has(file));
      if (running.length === 0) return [];
      for (const file of running)
        into.links.push([index, `${name} runs ${pathInHash(file)}`]);
      into.standIns.push(...held.standIns);
      into.quiet.push(...held.quiet);
      into.problems.push(...held.problems);
      return running;
    }

    /**
     * Every file that a build loads for an import of this one. The tracer covers
     * the files of the theme.
     */
    function runsWith(start: string): Set<string> {
      let running = runningWith.get(start);
      if (running) return running;
      running = new Set([start]);
      runningWith.set(start, running);
      // A set also visits what the loop adds.
      for (const file of running)
        for (const entry of load(file)?.imports ?? []) {
          if (entry.isSearched || entry.isType) continue;
          for (const target of files.resolveAll(
            entry.text,
            file,
            false,
            entry,
          )) {
            if (target.kind === "file" && !themeFiles.has(target.file))
              running.add(target.file);
            if (target.kind === "built")
              for (const item of target.files) running.add(item);
          }
        }
      return running;
    }

    /**
     * The file, and when it is an index file, everything that it exports from,
     * also through other index files. `uses` finds the nearest items there.
     */
    function throughIndexes(start: string): Set<string> {
      const found = new Set([start]);
      // A set also visits what the loop adds.
      for (const file of found) {
        const source = load(file);
        if (!source?.exports.isIndex || owners(file)) continue;
        for (const { text, isType } of source.imports)
          for (const target of isType ? [] : filesBehind(text, file))
            if (!themeFiles.has(target)) found.add(target);
      }
      return found;
    }

    /** The settings file that decided where an import leads. */
    function choiceOf(target: Target): Choice | undefined {
      if (target.kind === "missing") return undefined;
      if (target.kind !== "file") return target.chosen;
      return target.manifest === undefined
        ? undefined
        : { by: target.manifest, path: lineOf(target) };
    }

    // Not a constant, because `findOwners` needs it before this line runs.
    function lineOf(target: Extract<Target, { kind: "file" }>): string {
      return target.builtAs === undefined
        ? pathInHash(target.file)
        : `${pathInHash(target.file)} for ${target.builtAs}`;
    }

    /** Keeps what a target says about the item, and gives the files behind it. */
    function note(
      target: Target,
      into: Pick<Reached, "missing" | "standIns" | "quiet" | "problems">,
    ): readonly string[] {
      switch (target.kind) {
        case "missing":
          into.missing.push(target.missing);
          return [];
        case "built":
          into.standIns.push(target.package);
          into.quiet.push(...target.quiet);
          into.problems.push(...target.problems);
          return target.files;
        case "package":
        case "unknown":
          if (target.problem) into.problems.push(target.problem);
          return [];
        case "file":
        case "none":
          return [];
        default: {
          const _exhaustive: never = target;
          return _exhaustive;
        }
      }
    }

    /**
     * The style sheets behind an index file, also through exports that the item
     * does not use. The browser loads those files too, and a sheet changes the
     * whole page. The scripts there do not count, or one new component would
     * change every item. So this leaves out what such a script does when it
     * loads, such as a class that it sets on the page.
     */
    function stylesBehind(start: string): Pick<Reached, "files" | "problems"> {
      let styles = stylesOf.get(start);
      if (styles) return styles;
      const found = new Set<string>();
      const problems: Problem[] = [];
      const seen = new Set([start]);
      // A set also visits what the loop adds.
      for (const file of seen) {
        const source = load(file);
        if (source?.problems)
          problems.push(...source.problems.filter((entry) => entry.isHidden));
        for (const entry of source?.imports ?? []) {
          // The browser loads nothing for a type.
          if (entry.isSearched || entry.isType) continue;
          for (const target of files.resolveAll(
            entry.text,
            file,
            false,
            entry,
          )) {
            const more = nothingReached();
            const behindIt =
              target.kind === "file" ? [target.file] : note(target, more);
            problems.push(...more.problems.filter((item) => item.isHidden));
            for (const item of behindIt) {
              if (loaderOf(item) !== "script") {
                if (!themeFiles.has(item)) found.add(item);
              } else if (target.kind === "file") seen.add(item);
            }
          }
        }
      }
      styles = { files: [...found], problems };
      stylesOf.set(start, styles);
      return styles;
    }

    function hasExport(start: string, name: string): boolean {
      const seen = new Set([start]);
      // A set also visits what the loop adds.
      for (const file of seen) {
        const exports = load(file)?.exports;
        if (exports?.names.has(name)) return true;
        for (const entry of exports?.reExports ?? []) {
          if (entry.name !== null) continue;
          for (const target of filesBehind(entry.specifier, file))
            seen.add(target);
        }
      }
      return false;
    }

    function importsOf(file: string): Reached {
      let found = reachedFrom.get(file);
      if (found) return found;
      found = {
        ...nothingReached(),
        ...{ running: [], through: [], showsTheme: false },
      };
      const source = load(file);
      if (source?.problems) found.problems.push(...source.problems);
      const reached = new Set<string>();
      const running = new Set<string>();
      const targets = (source?.imports ?? []).flatMap((entry, place) => {
        const { text, names, isSearched, isType, inlineTypes } = entry;
        // `load` says so only for a type that the build of the app leaves out.
        return isSearched || isType
          ? []
          : files.resolveAll(text, file, false, entry).map((target, index) => ({
              ...{ target, text, names, onlyRuns: inlineTypes !== undefined },
              // A promotion can change the text of the import, but not its
              // place.
              line: (path: string) =>
                `${pathInHash(file)} ${place} ${path}${IN_BUILD[index]}`,
            }));
      });
      for (const { target, text, names, onlyRuns, line } of targets) {
        for (const entry of note(target, found)) reached.add(entry);
        const choice = choiceOf(target);
        if (choice) found.links.push([choice.by, line(choice.path)]);
        if (target.kind !== "file") continue;
        // The tracer covers the files of the theme.
        if (themeFiles.has(target.file)) {
          found.showsTheme ||= withoutQuery(text) !== text;
          continue;
        }
        const next = behind(target.file, names, owners);
        for (const entry of next.files) reached.add(entry);
        if (onlyRuns) {
          for (const entry of throughIndexes(target.file)) reached.add(entry);
          for (const entry of runsWith(target.file)) running.add(entry);
        } else if (!next.files.includes(target.file)) {
          found.through.push(target.file);
          if (commit) {
            const styles = stylesBehind(target.file);
            for (const entry of styles.files) reached.add(entry);
            found.problems.push(...styles.problems);
          }
        }
        found.links.push(...next.links);
        found.whole.push(...next.whole);
        found.missing.push(...next.missing);
        found.standIns.push(...next.standIns);
        found.quiet.push(...next.quiet);
        found.problems.push(...next.problems);
      }
      found.files = [...reached];
      found.running = [...running];
      reachedFrom.set(file, found);
      return found;
    }

    /**
     * The start files, and every file that counts for their imports at any depth.
     * A build can load more. An import of a name from an index file counts only
     * the files that have the name, and not the ones of the other exports. An
     * import that only runs its file counts all of them.
     */
    function reach(starts: Iterable<string>): Set<string> {
      const reached = new Set(starts);
      // A set also visits what the loop adds.
      for (const file of reached) {
        const { files: targets, running } = importsOf(file);
        for (const target of targets) reached.add(target);
        for (const target of running) reached.add(target);
      }
      return reached;
    }

    /**
     * True for an index file that can be here because it runs. It has no code of
     * its own, and each file that it runs counts. When an import also takes a name
     * from it, the lines of these names belong to its hash. In an approval from
     * 0.5.0 they are all of it. A commit has no such approval.
     */
    const onlyLeadsOn = (file: string): boolean =>
      !commit && load(file)?.exports.isIndex === true && !owners(file);

    if (forPages) {
      forPages(reach, owners);
      return {};
    }
    if (forShown) {
      forShown.tell(describeShown(forShown.starts));
      return {};
    }
    const described = new Set(items.map(({ id }) => id));
    const showing = new Map<string, boolean>();
    const readsTags = (file: string) => load(file)?.readsTags === true;
    const reached = entries.map((entry) => reach([entry]));
    const setup = reach(storybook);
    // The theme loads these for every item.
    const builtForTheme = reach(theme.built.flatMap((target) => target.files));
    const itemTheme = createItemTheme({
      theme,
      built: builtForTheme,
      files,
      components: new Set([
        ...reached.flatMap((own, index) =>
          items[index]!.kind === "docs" ? [] : [...own],
        ),
        ...reach(others.map(entryOf)),
      ]),
      setup,
      scanner,
    });
    const always = [
      ...theme.missing,
      ...[...setup].flatMap((file) => importsOf(file).missing),
    ];
    const problemsForAll = [
      ...theme.problems,
      ...theme.built.flatMap((target) => target.problems),
      // An approval does not cover these files, and a commit does.
      ...(commit ? [...setup].flatMap((file) => importsOf(file).problems) : []),
      ...[...storybook, ...preview].flatMap((file) => {
        const text = commit?.hiddenBy(file);
        return text ? [{ text, isHidden: true }] : [];
      }),
    ];

    return Object.fromEntries(
      items.map(({ id, kind }, index): [string, ItemSources] => {
        const entry = entries[index]!;
        const own = reached[index]!;
        const showsTheme =
          kind === "docs" ||
          [...own].some((file) => importsOf(file).showsTheme);
        const traced = showsTheme ? itemTheme.all() : itemTheme.trace(own);
        const all = new Set([
          ...own,
          ...reach(traced.files),
          ...builtForTheme,
          ...(commit ? setup : []),
        ]);
        const quiet = [
          ...preview,
          ...theme.built.flatMap((target) => target.quiet),
          ...[...all].flatMap((file) => importsOf(file).quiet),
          ...[...all].flatMap((file) => publicFiles?.namedBy(file) ?? []),
        ].filter((file) => !all.has(file));
        // The types decide what such a file does, also those behind them.
        if (withTypes && [...all].some(files.writesTypes))
          return [id, compare(id, withTypes()[id]!)];

        const uses = new Set<string>();
        const mine = new Set([entry]);
        for (const file of mine) {
          for (const target of importsOf(file).files) {
            const ids = [...(owners(target) ?? [])].filter((own) =>
              described.has(own),
            );
            if (ids.length === 0 || ids.includes(id)) mine.add(target);
            else for (const other of ids) uses.add(other);
          }
        }
        const missing = distinct([
          ...always,
          ...[...all].flatMap((file) => importsOf(file).missing),
        ]);
        const standIns = new Set([
          ...theme.built.map((target) => target.package),
          ...[...all].flatMap((file) => importsOf(file).standIns),
        ]);
        const problems = new Map(
          [
            ...problemsForAll,
            ...[...all].flatMap((file) => importsOf(file).problems),
          ].map((problem) => [problem.text, problem]),
        );
        return [
          id,
          compare(id, {
            files: hashes(all, quiet, traced),
            uses: [...uses].sort(),
            ...(missing.length > 0 && { missing }),
            ...(standIns.size > 0 && { standIns: [...standIns].sort() }),
            ...(problems.size > 0 && { problems: [...problems.values()] }),
          }),
        ];
      }),
    );

    function describeShown(starts: readonly string[]): ShownSources {
      const nothing: TracedTheme = { files: [], hashes: new Map() };
      /** With what the sheets import themselves. */
      const stylesOfAll = (all: Iterable<string>) =>
        reach(
          [...all].flatMap((file) =>
            importsOf(file).through.flatMap(
              (index) => stylesBehind(index).files,
            ),
          ),
        );
      const runningWithAll = (starts: Iterable<string>) =>
        new Set([...starts].flatMap((file) => [...runsWith(file)]));

      const first = [
        ...storybook.filter((file) => !isForNoPreview(file)),
        ...starts,
        ...themeFiles,
      ];
      const led = reach(first);
      const shared = new Set([...led, ...stylesOfAll(led)]);
      const runningForAll = runningWithAll(first);
      const users = new Set([...runningForAll, ...led]);
      const candidates = new Set<string>();
      return {
        shared: hashes(shared, [], nothing),
        items: Object.fromEntries(
          items.map(({ id }, index) => {
            const entry = entries[index]!;
            const own = reach([entry]);
            const styles = stylesOfAll(own);
            const leftOut = [
              ...runningForAll,
              ...runningWithAll([entry]),
            ].filter(
              (file) =>
                loaderOf(file) === "script" &&
                !own.has(file) &&
                !shared.has(file),
            );
            for (const file of leftOut) candidates.add(file);
            for (const file of [...own, ...runningWithAll([entry])])
              users.add(file);
            return [
              id,
              {
                styles: hashes(styles, [], nothing),
                leftOut: [...new Set(leftOut)],
              },
            ];
          }),
        ),
        // The items above fill both sets.
        takes: takenBy(users, candidates),
      };
    }

    function takenBy(
      users: ReadonlySet<string>,
      candidates: ReadonlySet<string>,
    ): ShownSources["takes"] {
      const taken: ShownSources["takes"] = new Map();
      for (const user of users) {
        const own = new Map<string, ReadonlySet<string> | null>();
        for (const entry of load(user)?.imports ?? []) {
          if (entry.isSearched || entry.isType) continue;
          const { text, names } = entry;
          for (const target of files.resolveAll(text, user, false, entry)) {
            if (target.kind !== "file" || !candidates.has(target.file))
              continue;
            const before = own.get(target.file);
            own.set(
              target.file,
              before === null || !names
                ? null
                : new Set([...(before ?? []), ...names]),
            );
          }
        }
        if (own.size > 0) taken.set(user, own);
      }
      return taken;
    }

    /** Adds what an approval from 0.5.0 can have, when that is something else. */
    function compare(id: string, now: ItemSources): ItemSources {
      const old = before?.()[id];
      const isSame =
        !old ||
        (isDeepStrictEqual(old.files, now.files) &&
          (old.missing?.length ?? 0) === (now.missing?.length ?? 0));
      if (isSame) return now;
      const { files, missing } = old;
      return { ...now, withTypes: { files, ...(missing && { missing }) } };
    }

    /**
     * True when the file can show the tags of a story that Storybook gives to it,
     * or something that it hands them to.
     */
    function showsTags(file: string): boolean {
      const known = showing.get(file);
      if (known !== undefined) return known;
      const source = load(file);
      const receivers = source?.tagReceivers ?? [];
      // A text in the config that names nothing, such as `theme: "light"`, can be
      // a file that a build of the app still has to write.
      const isOwn = (behind: readonly string[]) =>
        isMainFile(file) && behind.includes(file);
      const behindThem = receivers.flatMap((specifier) =>
        files
          .resolveAll(specifier, file)
          .flatMap((target) =>
            target.kind === "file"
              ? [target.file]
              : target.kind === "built" && !isOwn(target.files)
                ? target.files
                : [],
          ),
      );
      const shows =
        source?.readsTags === true ||
        source?.tagReceivers === null ||
        [...reach(behindThem)].some(readsTags);
      showing.set(file, shows);
      return shows;
    }

    /**
     * For a story of a commit, the hash without its status tag, unless something
     * can show the tag: the story, the setup of Storybook, or a file among `all`
     * that imports the story.
     */
    function hashOf(file: string, all: ReadonlySet<string>): string | null {
      const source = load(file);
      if (!source) return null;
      const { hash, sameStatus } = source;
      const isShown = () => {
        if (storybook.some(showsTags) || showsTags(file)) return true;
        const importers = [...all].filter(
          (other) => other !== file && importsOf(other).files.includes(file),
        );
        // A document shows only what it names itself. Other code can hand the
        // story on to each file of the item.
        return importers.every((other) => MDX_FILE.test(other))
          ? importers.some(readsTags)
          : [...all].some(readsTags);
      };
      return sameStatus === undefined || isShown() ? hash : sameStatus;
    }

    function hashes(
      all: ReadonlySet<string>,
      quiet: Iterable<string>,
      traced: TracedTheme,
    ): Record<string, string> {
      const found = new Map<string, string>();
      for (const file of quiet) {
        const hash = hashOf(file, all);
        if (hash !== null) found.set(file, hash);
      }
      const lines = new Map<string, Set<string>>();
      const indexes = new Set<string>();
      for (const file of all) {
        if (onlyLeadsOn(file)) {
          indexes.add(file);
          continue;
        }
        const hash = hashOf(file, all);
        if (hash !== null) found.set(file, hash);
        const { links, whole } = importsOf(file);
        if (!isOld) for (const entry of whole) indexes.add(entry);
        for (const [through, line] of links) {
          const known = lines.get(through);
          if (known) known.add(line);
          else lines.set(through, new Set([line]));
        }
      }
      for (const [through, used] of lines) {
        // An item can also import the package.json itself.
        const own = found.get(through) ?? [];
        // Approvals of the studio have no line for "use client".
        const { directives = [] } = (commit && load(through)?.exports) ?? {};
        const quoted = directives.map((text) => JSON.stringify(text));
        found.set(
          through,
          sha256([...used].sort().concat(quoted, own).join("\n")),
        );
      }
      for (const file of indexes) {
        const source = load(file);
        const named = found.get(file);
        if (!source) continue;
        // Its lines decide which file runs first. The hash of 0.5.0 lacks them.
        if (!named) found.set(file, source.hash);
        else if (!isOld) found.set(file, sha256(`${named}\n${source.hash}`));
      }
      for (const [file, hash] of traced.hashes) {
        // A built file can come from any part of a sheet in the same package.
        const whole = commit && found.get(file);
        found.set(file, whole ? sha256(`${whole}\n${hash}`) : hash);
      }
      return Object.fromEntries(
        [...found]
          .map(([file, hash]) => [keyOf(file), hash] as const)
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      );
    }
  }
}

/** A file on the way through index files. */
interface Step {
  file: string;
  /** The names that the import takes. Left out when it takes the whole file. */
  wanted?: readonly string[] | undefined;
  /** True when the way through this file gives no line for `Reached.links`. */
  hasNoLine?: boolean;
}

/** What the names of one import lead to. */
type Behind = Omit<Reached, "running" | "showsTheme" | "through">;

const nothingReached = (): Behind => ({
  files: [],
  links: [],
  whole: [],
  missing: [],
  standIns: [],
  quiet: [],
  problems: [],
});

function distinct(files: readonly MissingFile[]): MissingFile[] {
  return [...new Map(files.map((entry) => [entry.file, entry])).values()].sort(
    (a, b) => (a.file < b.file ? -1 : 1),
  );
}
