import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import {
  applyEdits,
  type Node as JsonNode,
  modify,
  parse,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { joinShortArrays, validateDesignKitConfig } from "../core/config";
import {
  componentKey,
  componentPath,
  componentStemOf,
  findComponent,
  findStories,
  isPlainFile,
  isComponentType,
  listNames,
  LOADED_STORY,
  pickComponent,
  storyNameFor,
} from "../core/find-component";
import {
  besideStyle,
  COMPONENT_FILE,
  CSS_FILE,
  fileSpecifiers,
  findLoadedFile,
  loadersOf,
  SCRIPT_FILE,
  SHEET_FILE,
  STYLE_FILE,
  withoutQuery,
} from "../core/imports";
import {
  addItem,
  findValue,
  hasCommentAt,
  losesComment,
  removeBeforeComment,
  removeChild,
  removeValue,
  setValue,
} from "../core/json-edit";
import {
  detectPackageManager,
  formatDesignKitCommand,
  isYarnClassic,
  type PackageManager,
  projectFolders,
  type ResolvedProjectPaths,
} from "../core/paths";
import {
  applyTextEdits,
  fileExports,
  isFallbackStory,
  type ModuleSpecifier,
  openStories,
  type ProjectImports,
  relativeSpecifier,
  setStoryStatus,
  toPosixPath,
  STATUS_TAGS,
  type TextEdit,
  withoutScriptExtension,
} from "../core/stories";
import {
  findStorybookFramework,
  storybookUsesVite,
} from "../core/storybook-framework";
import {
  findVitestConfig,
  registersStoryProject,
  registersVitestAddon,
} from "../core/story-tests";
import {
  type CommandOutput,
  FileConflict,
  FileTransaction,
  type FileTransactionOptions,
  type RunCommand,
  runCommand,
} from "../core/transaction";
import {
  approvalPath,
  type FileChange,
  followChanges,
  updateApproval,
  hashSource,
  placeOf,
  readApprovalFiles,
} from "../review/approval-file";
import { DESIGN_FILE_NAME } from "../review/contract";
import { parseDesignFile } from "../review/design-file";
import {
  designFileIds,
  idAfterMove,
  possibleDraftIds,
} from "../review/design-ids";
import { planPromotionFiles, writePromotionFiles } from "../review/promotions";
import { readMetaTags, StoryMetaError } from "../vitest/story-meta";
import {
  changeProject,
  CommandFailure,
  createResult,
  createWorkingImports,
  describeOutput,
  displayPath,
  errorDiagnostic,
  failed,
  isExcluded,
  loadProject,
  PLAIN_NAME,
  type Project,
  refuse,
  rollBack,
} from "./add";
import { describeKeptFiles } from "./recover";

export interface PromoteOptions extends SharedCliOptions {
  /**
   * Names of drafts, or of `ui` components in `storyCoverage.exclude`. They have
   * no folder and no extension.
   */
  components: readonly string[];
  /** Also promote the drafts that these components import. */
  withDeps: boolean;
  /** Skip ESLint and the story tests. */
  skipChecks: boolean;
}

export type PromoteStep = "move" | "eslint" | "story-tests";

/** Replacements for child processes in tests, and hooks for Approve. */
export interface PromoteDeps {
  runCommand?: RunCommand;
  /** Progress messages. Default: stderr. */
  log?: (message: string) => void;
  transaction?: FileTransactionOptions;
  /**
   * Keeps the story tests out of a Storybook that already runs. The one of the
   * review studio adds a script to each preview, and the tests fail with it.
   */
  noAttach?: boolean;
  /**
   * Set by Approve, which writes the approval file itself. Without it, the
   * command writes a file that says that nobody reviewed the component.
   */
  isReviewed?: boolean;
  /** Runs at the start of each step. */
  onStep?: (step: PromoteStep) => void;
  /** Runs before the first change. An error here changes nothing. */
  beforeMove?: () => Promise<void>;
  /** Runs when every file is in its new place, before the checks. */
  afterMove?: (change: PromotedChange) => Promise<void>;
  /** Runs after the checks. An error here restores every file too. */
  beforeCommit?: (change: PromotedChange) => Promise<void>;
}

export interface PromotedChange {
  /** Takes further changes, which a failure then also restores. */
  transaction: FileTransaction;
  moved: CommandResult["moved"];
}

/** Every file that the transaction wrote or moved. */
export function listChanges(
  { transaction, moved }: PromotedChange,
  appDir: string,
): FileChange[] {
  return [...transaction.writes].flatMap(([file, bytes]) => {
    // The new path of a file that moved has its own entry.
    if (bytes === null) return [];
    const to = displayPath({ appDir }, file);
    const from = moved.find((move) => move.to === to)?.from ?? to;
    const before = transaction.original(join(appDir, from));
    return [
      {
        from,
        to,
        before: before === null ? "" : hashSource(before),
        after: hashSource(bytes),
      },
    ];
  });
}

const COMPONENT_NAME = /^[A-Za-z0-9][\w-]*$/;
const REWRITTEN_FILE =
  /\.([cm]?[jt]sx?|vue|svelte|astro|mdx|css|pcss|postcss|scss|sass|less)$/;
/** Folders that hold no source files. Other dot folders are skipped too. */
const SKIPPED_FOLDERS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "storybook-static",
]);

/**
 * Runs `design-kit promote`. It moves reviewed drafts to the `ui` folder,
 * updates every import of them, and checks the result. A component that is
 * already in the `ui` folder and in `storyCoverage.exclude` stays in its folder.
 * The command sets the `agreed` tag in its story and removes its entry from the
 * list. An approval of another item follows the files that move or get a new
 * import. A component without an approval gets an approval file that says that
 * nobody reviewed it. A failure restores every file.
 */
export async function runPromote(
  options: PromoteOptions,
  deps: PromoteDeps = {},
): Promise<CommandResult> {
  const result = createResult("promote");
  const invalid = options.components.filter(
    (name) => !COMPONENT_NAME.test(name),
  );
  if (invalid.length > 0) {
    return refuse(
      result,
      2,
      ...invalid.map((name) =>
        errorDiagnostic(
          "promote.invalid-name",
          `"${name}" is not a component name. Use the file name of the draft without its extension, such as "button".`,
        ),
      ),
    );
  }
  return changeProject(options, result, (isHeld) =>
    promoteLocked(options, deps, result, isHeld),
  );
}

async function promoteLocked(
  options: PromoteOptions,
  deps: PromoteDeps,
  result: CommandResult,
  isHeld?: () => boolean,
): Promise<CommandResult> {
  const project = loadProject(options.cwd);
  if ("diagnostic" in project) return refuse(result, 2, project.diagnostic);

  const { paths } = project;
  const imports = createWorkingImports(paths, project.components);
  const names: string[] = [];
  const inPlace = new Set<string>();
  for (const name of new Set(options.components)) {
    const approved = componentPath(paths.ui, name);
    if (!existsSync(approved) || existsSync(draftFile(paths, name))) {
      names.push(name);
    } else if (isExcluded(project, approved)) {
      names.push(name);
      inPlace.add(name);
    } else {
      result.skipped.push({
        path: displayPath(paths, approved),
        reason: "already-approved",
      });
    }
  }
  if (names.length === 0) return result;

  const selection = selectComponents(
    names,
    inPlace,
    options.withDeps,
    paths,
    imports,
  );
  if (selection.collisions.length > 0) {
    return refuse(
      result,
      4,
      ...selection.collisions.map((file) => ({
        ...errorDiagnostic(
          "promote.target-exists",
          `${displayPath(paths, file)} already exists. Compare it with the draft, then delete one of them.`,
        ),
        file: displayPath(paths, file),
      })),
    );
  }
  if (selection.diagnostics.length > 0) {
    const isConflict = selection.diagnostics.some(({ id }) =>
      CONFLICT_IDS.has(id),
    );
    return refuse(result, isConflict ? 4 : 1, ...selection.diagnostics);
  }
  const runsChecks = !options.skipChecks && !options.dryRun;
  const unavailable = runsChecks ? findMissingTestSetup(paths) : null;
  if (unavailable) return refuse(result, 1, unavailable);

  const transaction = new FileTransaction({
    journal: { appDir: paths.appDir, command: "promote" },
    isHeld,
    ...deps.transaction,
  });
  try {
    deps.onStep?.("move");
    const plan = await planPromotion(selection, project);
    result.nextSteps.push(...describeUnchecked(plan.moves, paths));
    result.moved = plan.moves.map(({ from, to }) => ({
      from: displayPath(paths, from),
      to: displayPath(paths, to),
    }));
    const records = deps.isReviewed
      ? []
      : await planPromotionFiles(
          paths.appDir,
          listPromotedStories(selection, paths),
        );
    result.created = records
      .filter(({ before }) => before === null)
      .map(({ path }) => path);
    result.updated = [
      ...new Set([
        ...[...plan.updates.keys()].map((file) => displayPath(paths, file)),
        ...records.filter(({ before }) => before).map(({ path }) => path),
      ]),
    ].sort();
    const moved = [...selection.files.keys()];
    if (options.dryRun) {
      result.diagnostics.push(...checkDesignIds(moved, paths));
      transaction.commit();
      return result;
    }

    await deps.beforeMove?.();
    transaction.prepare(
      new Map<string, string | Buffer | null>([
        ...plan.moves.flatMap(
          ({ from, to, content }) =>
            [
              [to, content],
              [from, null],
            ] as const,
        ),
        ...plan.updates,
      ]),
    );
    assertUnchanged(plan, transaction, paths);
    for (const { from, to, content } of plan.moves) {
      transaction.move(from, to, content);
    }
    for (const [file, content] of plan.updates) {
      transaction.write(file, content);
    }
    const change = { transaction, moved: result.moved };
    await deps.afterMove?.(change);

    if (runsChecks) {
      await runChecks(
        [
          ...plan.moves.map(({ to }) => to),
          ...[...selection.inPlace.values()].flat(),
        ],
        paths,
        deps,
      );
      const framework = findStorybookWithoutVite(paths.appDir);
      if (framework !== null)
        result.diagnostics.push({
          id: "promote.no-story-tests",
          severity: "warning",
          message: `No story test ran on the promoted files. Storybook uses ${framework}, which does not build with Vite, and @storybook/addon-vitest needs Vite. Look at the stories in Storybook before you open the pull request.`,
        });
    } else {
      result.diagnostics.push({
        id: "promote.checks-skipped",
        severity: "warning",
        message:
          "--skip-checks was set, so ESLint and the story tests did not run on the promoted files.",
      });
    }
    result.nextSteps.push(
      [
        `Open a pull request with this change. The ${plan.moves.length > 0 ? "move" : "new status tag"} and its review are the approval record.`,
        ...(records.length > 0
          ? [
              `${records.map(({ path }) => path).join(" and ")} ${records.length > 1 ? "say" : "says"} that nobody reviewed ${records.map(({ name }) => name).join(" and ")} in the studio. To review ${records.length > 1 ? "them" : "it"} there, run "${formatDesignKitCommand(paths.appDir, "review")}".`,
            ]
          : []),
      ].join(" "),
    );
    await deps.beforeCommit?.(change);
    await writePromotionFiles(records, {
      ...{ appDir: paths.appDir, config: project.config },
      ...{ transaction, run: deps.runCommand },
    });
    const saved = plan.moves.filter(({ from }) => existsSync(from));
    if (saved.length > 0) {
      throw filesChanged(
        saved.map(({ from }) => from),
        "during the checks, so nothing was promoted",
        paths,
      );
    }
    result.diagnostics.push(...checkDesignIds(moved, paths));
    transaction.commit();
    result.diagnostics.push(
      ...describeKeptFiles(paths.appDir, result.command, transaction.kept),
    );
    return result;
  } catch (error) {
    const failure =
      error instanceof FileConflict
        ? filesChanged(
            [error.path],
            transaction.lateEdits().includes(error.path)
              ? "during the checks, so nothing was promoted"
              : "right before Design-Kit changed it, so nothing was promoted",
            paths,
          )
        : error;
    return rollBack(result, transaction, paths, failure, {
      exitCode: 1,
      id: "promote.failed",
    });
  }
}

/**
 * A draft can get another Storybook id with the move, and design-review.json may
 * still name the old one. Only Storybook knows the new id. Approve asks it, and
 * edits the file.
 */
function checkDesignIds(
  names: readonly string[],
  paths: ResolvedProjectPaths,
): Diagnostic[] {
  const file = join(paths.appDir, DESIGN_FILE_NAME);
  if (names.length === 0 || !existsSync(file)) return [];
  const designs = parseDesignFile(readFileSync(file, "utf8"));
  // The studio reports the errors of the file.
  if (!designs.ok) return [];
  const ids = designFileIds(designs.file);
  const folders = {
    draft: displayPath(paths, paths.draft),
    ui: displayPath(paths, paths.ui),
  };
  return names
    .flatMap((name) => possibleDraftIds(name, folders))
    .filter((id) => ids.has(id) && idAfterMove(id, folders) !== id)
    .map((id) => ({
      id: "promote.design-id",
      severity: "warning",
      message: `${DESIGN_FILE_NAME} names "${id}", which looks like the Storybook id of the draft. After the move the id is probably "${idAfterMove(id, folders)}", and then the designs and decisions for the old id do not apply.`,
      file: DESIGN_FILE_NAME,
      fix: `Look up the new id in Storybook, and replace "${id}" with it.`,
    }));
}

// Preconditions

/** Problems that exit 4, because a file in the project needs a decision. */
const CONFLICT_IDS = new Set([
  "promote.duplicate-story",
  "promote.fallback-story",
  "promote.missing-story",
  "promote.already-approved",
]);

interface Selection {
  /** Draft files of each selected component. */
  files: Map<string, string[]>;
  /** Files of each excluded component that stays in the `ui` folder. */
  inPlace: Map<string, string[]>;
  /** Files in `ui` that a move would overwrite. */
  collisions: string[];
  diagnostics: Diagnostic[];
}

/** The story of each selected component, at its path after the move. */
function listPromotedStories(
  { files, inPlace }: Selection,
  paths: ResolvedProjectPaths,
): { name: string; storyFile: string }[] {
  return [...files, ...inPlace].flatMap(([name, siblings]) => {
    const story = siblings
      .map((file) => basename(file))
      .find((file) => file.replace(LOADED_STORY, "") === name);
    return story === undefined
      ? []
      : [{ name, storyFile: displayPath(paths, join(paths.ui, story)) }];
  });
}

/** Checks each component, and with `withDeps` each draft that those import. */
function selectComponents(
  names: readonly string[],
  inPlace: ReadonlySet<string>,
  withDeps: boolean,
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): Selection {
  const selection: Selection = {
    files: new Map(),
    inPlace: new Map(),
    collisions: [],
    diagnostics: [],
  };
  const queue = [...names];
  const queued = new Set(names);
  const imported: { name: string; from: string; target: string }[] = [];
  const draftRefs = new Map<string, DraftImports>();
  const referencesFrom = (from: string) => {
    const known = draftRefs.get(from);
    if (known) return known;
    const found = draftImports(from, paths, imports);
    draftRefs.set(from, found);
    return found;
  };
  let draftFiles: string[] | undefined;

  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const staysInPlace = inPlace.has(name);
    const file = draftFile(paths, name);
    if (!staysInPlace && !existsSync(file)) {
      selection.diagnostics.push({
        ...errorDiagnostic(
          "promote.no-draft",
          `${displayPath(paths, file)} does not exist.`,
        ),
        // `add` accepts other names only for a file that exists.
        fix: existsSync(paths.componentsFile)
          ? `${PLAIN_NAME.test(name) ? "Run" : "Create the file, then run"} "${formatDesignKitCommand(paths.appDir, `add ${name}`)}".`
          : "Create the file and a story beside it.",
      });
      continue;
    }
    const folder = staysInPlace ? paths.ui : paths.draft;
    const component = findComponent(folder, name);
    if (component.kind === "several") {
      selection.diagnostics.push({
        ...errorDiagnostic(
          "promote.several-components",
          `${component.names.join(" and ")} can both be the component ${name}, so nothing was promoted.`,
        ),
        file: displayPath(paths, join(folder, component.names[0]!)),
        fix: "Keep one of them, or give the other one another name.",
      });
      continue;
    }
    const files = siblingFiles(folder, name);
    if (!staysInPlace) {
      const added = new Set<string>();
      const all = new Set(files);
      for (const from of all) {
        for (const { target } of referencesFrom(from)) {
          if (
            !isStyleSheet(target) ||
            componentOf(target, paths) ||
            all.has(target)
          )
            continue;
          all.add(target);
          added.add(target);
        }
      }
      if (added.size > 0) {
        draftFiles ??= sourceFiles(paths.draft);
        const users = draftFiles.flatMap(referencesFrom);
        // A sheet stays with any draft that still needs it, including a sheet
        // that cannot move because another draft imports it.
        let previous: number;
        do {
          previous = added.size;
          for (const { from, target } of users) {
            if (all.has(from) || !added.delete(target)) continue;
            all.delete(target);
          }
        } while (added.size !== previous);
        files.push(...[...added].sort());
      }
    }
    if (staysInPlace) selection.inPlace.set(name, files);
    else {
      selection.files.set(name, files);
      selection.collisions.push(
        ...new Set([
          ...files.flatMap((from) => {
            const to = approvedPath(paths, from);
            if (LOADED_STORY.test(to)) return findStories(to);
            return existsSync(to) ? [to] : [];
          }),
          ...describeTaken(paths, name),
        ]),
      );
    }
    selection.diagnostics.push(...checkStory(name, staysInPlace, paths, files));

    const moving = new Set(files);
    for (const { from, target } of files.flatMap(referencesFrom)) {
      const dependency = componentOf(target, paths);
      if (moving.has(target) || dependency === name) continue;
      if (withDeps && dependency) {
        if (!queued.has(dependency)) queue.push(dependency);
        queued.add(dependency);
      } else imported.push({ name, from, target });
    }
  }

  const moving = new Set([...selection.files.values()].flat());
  const seen = new Set<string>();
  for (const { name, from, target } of imported) {
    if (moving.has(target) || seen.has(target)) continue;
    seen.add(target);
    const dependency = componentOf(target, paths);
    if (dependency && selection.files.has(dependency)) continue;
    const shown = displayPath(paths, target);
    const helper =
      dependency?.startsWith(`${name}.`) &&
      isComponentType(target) &&
      /\.[jt]sx$/.test(target);
    selection.diagnostics.push({
      ...errorDiagnostic(
        "promote.draft-dependency",
        `${basename(from)} imports ${shown}, which is still in the draft folder.`,
      ),
      file: displayPath(paths, from),
      fix: helper
        ? `${basename(target)} counts as a component of its own, because its name ends like the one of a component. Rename it to ${basename(target).slice(0, -1)} and keep JSX out of it. Or write a story for it, and promote it with --with-deps.`
        : dependency
          ? `Ask for a review of ${dependency}, then run "${formatDesignKitCommand(paths.appDir, `promote ${name} --with-deps`)}".`
          : `Move ${shown} out of the draft folder. It is not a component, so this command cannot promote it.`,
    });
  }
  return selection;
}

function checkStory(
  name: string,
  staysInPlace: boolean,
  paths: ResolvedProjectPaths,
  files: readonly string[],
): Diagnostic[] {
  const component = componentPath(staysInPlace ? paths.ui : paths.draft, name);
  const [story, other] = findStories(component);
  const newStory = storyNameFor(component);
  const file = displayPath(paths, story ?? join(dirname(component), newStory));
  if (story === undefined) {
    return [
      {
        ...errorDiagnostic(
          staysInPlace ? "promote.missing-story" : "promote.no-story",
          `${name} has no story file.`,
        ),
        file,
        // `add` writes stories only for the files of shadcn.
        fix:
          component.endsWith(".tsx") && existsSync(paths.componentsFile)
            ? `Run "${formatDesignKitCommand(paths.appDir, `add ${name}`)}".`
            : `Write ${newStory} beside the component.`,
      },
    ];
  }
  if (other !== undefined) {
    return [
      {
        ...errorDiagnostic(
          "promote.duplicate-story",
          `${name} has two story files, ${basename(story)} and ${basename(other)}. Both stories would have the same Storybook ID.`,
        ),
        file,
        fix: "Keep only one of the two files.",
      },
    ];
  }
  return files
    .filter((path) => LOADED_STORY.test(path))
    .flatMap((path) =>
      checkStoryFile(name, staysInPlace, paths, component, path),
    );
}

function checkStoryFile(
  name: string,
  staysInPlace: boolean,
  paths: ResolvedProjectPaths,
  component: string,
  story: string,
): Diagnostic[] {
  const file = displayPath(paths, story);
  const content = readFileSync(story, "utf8");
  const diagnostics: Diagnostic[] = [];
  if (isFallbackStory(content)) {
    diagnostics.push({
      ...errorDiagnostic(
        "promote.fallback-story",
        `The story of ${name} is still the fallback that "design-kit add" wrote, so nobody has reviewed the real states of the component.`,
      ),
      file,
      fix: "Write stories that show the real states, and delete the @design-kit-fallback-story comment. If the component has only its default state, say so in a comment above that story.",
    });
  }
  const notProposed = (message: string) =>
    diagnostics.push({
      ...errorDiagnostic("promote.not-proposed", message),
      file,
    });
  let step = "read from";
  try {
    const tags = readMetaTags(content, file);
    step = "changed in";
    const found = STATUS_TAGS.filter((tag) => tags.has(tag));
    if (staysInPlace && found.length === 1 && found[0] === "agreed") {
      diagnostics.push({
        ...errorDiagnostic(
          "promote.already-approved",
          `The story of ${name} already has the "agreed" tag, but storyCoverage.exclude still lists the component.`,
        ),
        file,
        fix: `If a person approved ${name}, remove ${displayPath(paths, component)} from storyCoverage.exclude in design-kit.json. If not, set the tag to "proposed" and ask for a review.`,
      });
    } else if (found.length !== 1 || found[0] !== "proposed") {
      notProposed(
        `The story meta of ${name} must have "proposed" as its only status tag. It has ${found.length === 0 ? "none" : found.map((tag) => `"${tag}"`).join(", ")}.`,
      );
    } else {
      // The plan makes this change later, and an error there names no component.
      setStoryStatus(content, "agreed", file);
    }
  } catch (error) {
    if (!(error instanceof StoryMetaError)) throw error;
    notProposed(
      `The status of ${name} cannot be ${step} its story. ${error.message}`,
    );
  }
  for (const { name: exported, readable } of openStories(content, story)) {
    diagnostics.push({
      ...errorDiagnostic(
        "promote.open-question",
        readable
          ? `The story ${exported} of ${name} has the "open" tag, so a question about it has no answer yet.`
          : `The tags of the story ${exported} of ${name} cannot be read. Write them as an array of string literals.`,
      ),
      file,
    });
  }
  return diagnostics;
}

type DraftImports = { from: string; target: string }[];

const isStyleSheet = (file: string): boolean =>
  CSS_FILE.test(file) || SHEET_FILE.test(file);

/** Files in the draft folder that this file imports. */
function draftImports(
  from: string,
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): DraftImports {
  if (!REWRITTEN_FILE.test(from)) return [];
  const targets = new Set<string>();
  for (const specifier of fileSpecifiers(readFileSync(from, "utf8"), from)) {
    const { text, rule, isUnclear, isSearched } = specifier;
    if (rule === "guess" || rule === "asset" || isUnclear || isSearched)
      continue;
    const path = withoutQuery(text);
    for (const loader of loadersOf(from, specifier)) {
      const place =
        besideStyle(path, from, undefined, loader) ??
        imports.resolve(path, dirname(from));
      if (!place || !isInside(place, paths.draft)) continue;
      const file = findLoadedFile(place, loader);
      if (file) targets.add(file);
    }
  }
  return [...targets].map((target) => ({ from, target }));
}

/** The draft component that a file belongs to, or null for a shared file. */
function componentOf(file: string, paths: ResolvedProjectPaths): string | null {
  if (dirname(file) !== paths.draft) return null;
  return componentStemOf(listNames(paths.draft), basename(file));
}

function siblingFiles(folder: string, name: string): string[] {
  const names = listNames(folder);
  return names
    .filter(
      (file) =>
        file.startsWith(`${name}.`) && componentStemOf(names, file) === name,
    )
    .map((file) => join(folder, file));
}

function approvedPath(paths: ResolvedProjectPaths, from: string): string {
  return join(paths.ui, relative(paths.draft, from));
}

function draftFile(paths: ResolvedProjectPaths, name: string): string {
  return componentPath(paths.draft, name);
}

/** The files in `ui` that already are the component with this name. */
function describeTaken(paths: ResolvedProjectPaths, name: string): string[] {
  const names = listNames(paths.ui);
  const stems = new Set(
    names
      .filter((file) => componentKey(file) === name.toLowerCase())
      .map((file) => basename(file, extname(file))),
  );
  return [...stems].flatMap((stem) => {
    const found = pickComponent(names, stem);
    const matches =
      found.kind === "file"
        ? [found.name]
        : found.kind === "several"
          ? found.names
          : [];
    return matches.map((file) => join(paths.ui, file));
  });
}

/**
 * The framework of a Storybook that does not build with Vite. The Vitest addon
 * cannot run its stories.
 */
function findStorybookWithoutVite(appDir: string): string | null {
  const framework = findStorybookFramework(appDir);
  return framework === null || storybookUsesVite(appDir, framework)
    ? null
    : framework;
}

/**
 * `storybook tools test run` needs the addon in .storybook/main.* and its
 * project in a Vitest config. Returns an error for the part that is missing.
 * A Storybook that does not build with Vite has no story tests, so nothing is
 * missing there.
 */
export function findMissingTestSetup(
  paths: ResolvedProjectPaths,
): Diagnostic | null {
  if (findStorybookWithoutVite(paths.appDir) !== null) return null;
  const storybook = join(paths.appDir, ".storybook");
  if (
    !existsSync(storybook) ||
    !readdirSync(storybook).some(
      (name) =>
        /^main\.[cm]?[jt]sx?$/.test(name) &&
        registersVitestAddon(join(storybook, name)),
    )
  ) {
    return {
      ...errorDiagnostic(
        "promote.tests-unavailable",
        "@storybook/addon-vitest is not registered in .storybook/main.*, so the story tests cannot run. Nothing was promoted.",
      ),
      fix: `Run "${formatDesignKitCommand(paths.appDir, "init")}".`,
    };
  }
  // The addon also looks for a Vitest config in the folders above the app.
  const vitest = findVitestConfig(projectFolders(paths.appDir));
  if (vitest === null || !registersStoryProject(vitest)) {
    return {
      ...errorDiagnostic(
        "promote.tests-unavailable",
        "No Vitest config has a storybook project, so the story tests cannot run. Nothing was promoted.",
      ),
      fix: `Run "${formatDesignKitCommand(paths.appDir, "init")}", or add createStorybookTestProject({ rootDir: import.meta.dirname }) from "@devdogsuga/design-kit/vitest" to test.projects in vitest.config.ts.`,
    };
  }
  return null;
}

// Plan

interface PromotionPlan {
  moves: { from: string; to: string; content: string | Buffer }[];
  /** New text of files that stay where they are. */
  updates: Map<string, string>;
  /** The files as the plan read them. */
  sources: Map<string, Buffer>;
}

/** What a person has to do for the files that promote cannot read or export. */
function describeUnchecked(
  moves: PromotionPlan["moves"],
  paths: ResolvedProjectPaths,
): string[] {
  const steps: string[] = [];
  for (const { to } of moves) {
    const file = displayPath(paths, to);
    if (!REWRITTEN_FILE.test(to) && !isPlainFile(to))
      steps.push(
        `promote moved ${file} without a change to its text. It cannot read files of the type "${extname(to)}", so it did not check their imports. Check the imports in this file, and in the files that import it.`,
      );
    if (COMPONENT_FILE.test(to) && existsSync(join(paths.ui, "index.ts")))
      steps.push(
        `promote added no export of ${file} to ${displayPath(paths, join(paths.ui, "index.ts"))}, because such a file has only a default export. Add one with a name if other files need it.`,
      );
  }
  return steps;
}

/** How long the plan may keep the review server from other requests. */
const MAX_TURN_MS = 25;

async function planPromotion(
  selection: Selection,
  { paths, components }: Pick<Project, "paths" | "components">,
): Promise<PromotionPlan> {
  const targets = new Map(
    [...selection.files.values()]
      .flat()
      .map((from): [string, string] => [from, approvedPath(paths, from)]),
  );
  const rewrite = createImportRewriter(targets, paths, components);

  const sources = new Map<string, Buffer>();
  const moves = [...targets].map(([from, to]) => {
    const bytes = readFileSync(from);
    sources.set(from, bytes);
    if (!REWRITTEN_FILE.test(from)) return { from, to, content: bytes };
    const content = rewrite(bytes.toString("utf8"), from, to);
    return {
      from,
      to,
      content: LOADED_STORY.test(from)
        ? setStoryStatus(content, "agreed", from)
        : content,
    };
  });

  const updates = new Map<string, string>();
  /** Applies one more change to a file. `read` is what an earlier read found. */
  const update = (
    file: string,
    change: (content: string) => string,
    read?: Buffer,
  ): void => {
    const bytes = sources.get(file) ?? read ?? readFileSync(file);
    const content = updates.get(file) ?? bytes.toString("utf8");
    const next = change(content);
    if (next === content) return;
    sources.set(file, bytes);
    updates.set(file, next);
  };
  const files = new Set([
    ...sourceFiles(paths.appDir),
    ...sourceFiles(paths.draft),
    ...sourceFiles(paths.ui),
  ]);
  let turn = performance.now();
  for (const file of files) {
    if (performance.now() - turn > MAX_TURN_MS) {
      await nextTurn();
      turn = performance.now();
    }
    if (targets.has(file)) continue;
    update(file, (content) => rewrite(content, file, file));
  }

  for (const name of selection.inPlace.keys()) {
    // The story may also import a draft that moves.
    for (const story of findStories(componentPath(paths.ui, name))) {
      update(story, (content) => setStoryStatus(content, "agreed", story));
    }
  }

  const index = join(paths.ui, "index.ts");
  if (existsSync(index)) {
    update(index, (content) =>
      addIndexExports(
        content,
        [...selection.files.keys()].filter((name) =>
          SCRIPT_FILE.test(draftFile(paths, name)),
        ),
      ),
    );
  }

  const changes = [
    ...moves,
    ...[...updates].map(([file, content]) => ({
      from: file,
      to: file,
      content,
    })),
  ].map(({ from, to, content }): FileChange => ({
    from: displayPath(paths, from),
    to: displayPath(paths, to),
    before: hashSource(sources.get(from)!),
    after: hashSource(Buffer.from(content)),
  }));
  /**
   * The hash of an index file or of the theme is not the one of its bytes, and
   * it stays. So does the hash of a style sheet that someone changed after the
   * approval, and then the approval still does not count.
   */
  const keepsHash = (path: string) =>
    STYLE_FILE.test(path) ||
    (SCRIPT_FILE.test(path) &&
      fileExports(sources.get(join(paths.appDir, path))!.toString("utf8"), path)
        .isIndex);
  const place = placeOf(paths.appDir);
  const { approvals, contents } = await readApprovalFiles(paths.appDir);
  for (const approval of Object.values(approvals)) {
    const isApproved = ({ from, before }: FileChange) =>
      approval.files[from] === before;
    // Someone changed the file after the approval, so it does not count.
    const isStale = changes.some(
      (change) =>
        Object.hasOwn(approval.files, change.from) &&
        !isApproved(change) &&
        !keepsHash(change.from),
    );
    const files = followChanges(approval.files, changes);
    // Null for a file that a person gave a name that is no item id.
    const path = approvalPath(approval.item);
    if (path === null || isStale || isDeepStrictEqual(files, approval.files))
      continue;
    update(
      join(paths.appDir, path),
      (before) => updateApproval(before, { ...approval, files }, place),
      contents.get(path),
    );
  }

  const promoted = [
    ...[...selection.files.keys()].map((name) => draftFile(paths, name)),
    ...[...selection.inPlace.keys()].map((name) =>
      componentPath(paths.ui, name),
    ),
  ].flatMap((file) =>
    [paths.ui, paths.draft].map((folder) =>
      displayPath(paths, join(folder, basename(file))),
    ),
  );
  update(paths.configFile, (config) => {
    const next = removeExcludes(config, promoted);
    if (next !== config) {
      assertValidConfig(next, displayPath(paths, paths.configFile));
    }
    return next;
  });
  return { moves, updates, sources };
}

/**
 * The plan takes a while, and it lets other work run. A file that someone saved
 * since then would lose that change. The transaction stops for later edits.
 */
function assertUnchanged(
  { moves, sources }: PromotionPlan,
  transaction: FileTransaction,
  paths: ResolvedProjectPaths,
): void {
  const changed = [...sources].flatMap(([file, bytes]) =>
    transaction.original(file)?.equals(bytes) ? [] : [file],
  );
  const created = moves.flatMap(({ to }) =>
    transaction.original(to) === null ? [] : [to],
  );
  if (changed.length + created.length > 0)
    throw filesChanged(
      [...changed, ...created],
      "while Design-Kit prepared the move, so nothing moved",
      paths,
    );
}

function filesChanged(
  files: readonly string[],
  when: string,
  paths: ResolvedProjectPaths,
): CommandFailure {
  return new CommandFailure(1, {
    ...errorDiagnostic(
      "promote.files-changed",
      `${files.map((file) => displayPath(paths, file)).join(", ")} changed ${when}.`,
    ),
    fix: "Try again.",
  });
}

/**
 * Removes components from `storyCoverage.exclude` in the text of
 * design-kit.json, because the story coverage check fails for an entry that has
 * a story. An empty list goes away together with its key, unless a comment would
 * go with it. A list without comments goes on one line when it fits, as Prettier
 * formats it. A comment behind an entry on its line goes with the entry, unless
 * `keepsComments` is set.
 */
export function removeExcludes(
  text: string,
  files: readonly string[],
  { keepsComments = false } = {},
): string {
  const remove = keepsComments ? removeBeforeComment : removeChild;
  const isPromoted = ({ value }: JsonNode) =>
    files.includes(posix.normalize(String(value).replaceAll("\\", "/")));
  let result = text;
  for (;;) {
    const root = parseTree(result, [], { allowTrailingComma: true });
    const list = root && findValue(root, ["storyCoverage", "exclude"]);
    const items = list?.children ?? [];
    const index = items.findIndex(isPromoted);
    if (index !== -1) {
      result = remove(result, items, index);
      continue;
    }
    if (result === text) return text;
    if (items.length === 0) {
      // `exclude` is the only key that the schema allows in `storyCoverage`.
      const without = removeValue(result, ["storyCoverage"]);
      if (!losesComment(result, without)) return without;
    }
    return joinShortArrays(result, ["storyCoverage", "exclude"]);
  }
}

/**
 * Adds a component to `storyCoverage.exclude` in the text of design-kit.json,
 * unless it is there. Comments stay, and the list has the layout of Prettier.
 */
export function addExclude(text: string, file: string): string {
  const path = ["storyCoverage", "exclude"] as const;
  const root = parseTree(text, [], { allowTrailingComma: true });
  const list = root && findValue(root, path);
  const entries = (list?.children ?? []).map(({ value }) => String(value));
  if (
    entries.some(
      (entry) => posix.normalize(entry.replaceAll("\\", "/")) === file,
    )
  )
    return text;
  const next = hasCommentAt(text, path)
    ? addItem(text, path, file)
    : setList(list ? text : setValue(text, path, []));
  return joinShortArrays(next, [...path]);

  // `modify` moves comments when it adds a key, and none when it sets one.
  function setList(json: string): string {
    const formattingOptions = { insertSpaces: true, tabSize: 2 };
    return applyEdits(
      json,
      modify(json, [...path], [...entries, file], { formattingOptions }),
    );
  }
}

/** Throws when an edit of design-kit.json broke its syntax or its schema. */
function assertValidConfig(text: string, file: string): void {
  const problems: ParseError[] = [];
  const value: unknown = parse(text, problems, { allowTrailingComma: true });
  const validation = validateDesignKitConfig(value);
  const errors =
    problems.length > 0
      ? problems.map(
          ({ error, offset }) =>
            `${printParseErrorCode(error)} at offset ${offset}`,
        )
      : validation.ok
        ? []
        : validation.errors;
  if (errors.length === 0) return;
  throw new CommandFailure(1, {
    ...errorDiagnostic(
      "promote.failed",
      `Design-Kit could not remove the promoted components from storyCoverage.exclude, because the new ${file} would not be valid: ${errors.join(" ")}`,
    ),
    file,
    fix: "Remove the components from storyCoverage.exclude by hand, then run promote again.",
  });
}

type ImportRewriter = (content: string, from: string, to: string) => string;

/**
 * Returns a function that updates the import paths of one file that moves from
 * `from` to `to`. A file that stays has the same path twice. Relative imports
 * stay relative. An alias import stays one when it leads to the new file.
 */
function createImportRewriter(
  targets: ReadonlyMap<string, string>,
  paths: ResolvedProjectPaths,
  components: Project["components"],
): ImportRewriter {
  const imports = createWorkingImports(paths, components);
  // Nothing has moved yet, so no file is at the new path of a draft.
  const afterMove = createWorkingImports(paths, components, { moves: targets });
  // Imports leave out script extensions, so the lookup does too.
  const moved = new Map(
    [...targets].flatMap(([from, to]) => [
      [from, { path: to, file: to }] as const,
      [
        withoutScriptExtension(from),
        { path: withoutScriptExtension(to), file: to },
      ] as const,
    ]),
  );

  const nextSpecifier = (
    { text, loader }: ModuleSpecifier,
    from: string,
    to: string,
  ): string => {
    const path = withoutQuery(text);
    const query = text.slice(path.length);
    const isBeside = besideStyle(path, from, undefined, loader) !== null;
    const at = (folder: string) =>
      isBeside ? join(folder, path) : imports.resolve(path, folder);
    const target = at(dirname(from));
    if (!target) return text;
    const base = withoutScriptExtension(target);
    const extension = target.slice(base.length);
    const exact = moved.get(target);
    const next = exact ?? moved.get(base);
    if (isBeside || path.startsWith(".")) {
      const destination = next ? next.path + (exact ? "" : extension) : target;
      // Two files that move together keep the import between them.
      if (at(dirname(to)) === destination) return text;
      return relativeSpecifier(dirname(to), destination) + query;
    }
    if (!next) return text;
    let name = basename(next.path) + (exact ? "" : extension);
    // An alias such as "Widget" may name a file whose extension it leaves out.
    const stem = withoutScriptExtension(name);
    if (!path.endsWith(name.slice(stem.length))) name = stem;
    return afterMove.specifier("ui", name, dirname(to), next.file) + query;
  };

  /**
   * A path in Sass or Less can leave out the extension and the `_` of a file, so
   * only the file shows whether it moves. The new path leaves out the same.
   */
  const nextInSheet = (
    specifier: ModuleSpecifier,
    from: string,
    to: string,
  ): string => {
    const { text } = specifier;
    const path = withoutQuery(text);
    // Without Vite, Sass can find a file where Vite finds none.
    const places = loadersOf(from, specifier).map((loader) => {
      const beside = besideStyle(path, from, undefined, loader);
      const target = beside ?? imports.resolve(path, dirname(from));
      return { beside, target, file: target && findLoadedFile(target, loader) };
    });
    const place = places.find(({ file }) => file) ?? places[0];
    if (!place?.target) return text;
    const { beside, target, file } = place;
    const next = file && targets.get(file);
    const query = text.slice(path.length);
    const destination =
      next && file
        ? join(dirname(next), relative(dirname(file), target))
        : target;
    if (beside === null && !path.startsWith(".")) {
      if (!next) return text;
      // TypeScript finds a sheet only by its whole name.
      const whole = toPosixPath(relative(paths.ui, next));
      const found = afterMove.specifier("ui", whole, dirname(to), next);
      return (
        found.slice(0, -whole.length) +
        toPosixPath(relative(paths.ui, destination)) +
        query
      );
    }
    return resolve(dirname(to), path) === destination
      ? text
      : relativeSpecifier(dirname(to), destination) + query;
  };

  return (content, from, to) => {
    // A tsconfig alias may have any name, so the text alone does not show
    // whether a file imports a promoted component.
    const edits: TextEdit[] = fileSpecifiers(content, from).flatMap(
      (specifier) => {
        const { text, start, end, isUnclear, rule } = specifier;
        if (isUnclear || rule === "guess") return [];
        const usesSheetLoader =
          specifier.loader === "sass" ||
          specifier.loader === "less" ||
          (specifier.loader === undefined && SHEET_FILE.test(from));
        const next = usesSheetLoader
          ? nextInSheet(specifier, from, to)
          : nextSpecifier(specifier, from, to);
        if (next === text) return [];
        const isPlain = content.slice(start, end) === text;
        return [{ start, end, text: isPlain ? next : encodePath(next) }];
      },
    );
    return applyTextEdits(content, edits);
  };
}

/**
 * For a path that has escapes in Sass or Less, where a space or a bracket can end
 * it. Sass, Less and Vite all read percent codes.
 */
const encodePath = (path: string): string =>
  encodeURI(path).replace(
    /['()]/g,
    (sign) => `%${sign.charCodeAt(0).toString(16)}`,
  );

/** Adds `export * from` lines in alphabetical order. */
function addIndexExports(content: string, names: readonly string[]): string {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  let result = content;
  for (const name of names) {
    const exported = [
      ...result.matchAll(
        /^export\s+(\*|[^"';]*?)\s*from\s*["']\.\/([^"']+)["'];?[^\S\r\n]*(?:\r?\n|$)/gm,
      ),
    ].map((match) => ({
      name: withoutScriptExtension(match[2]!),
      star: match[1] === "*",
      typeOnly: /^type\b/.test(match[1]!),
      start: match.index,
      end: match.index + match[0].length,
    }));
    // A line such as `export { Button } from "./button"` is a choice someone made.
    if (exported.some((entry) => entry.name === name && !entry.typeOnly)) {
      continue;
    }

    const line = `export * from "./${name}";${newline}`;
    const stars = exported.filter((entry) => entry.star);
    const after = stars.find((entry) => entry.name > name);
    const position = after?.start ?? stars.at(-1)?.end ?? result.length;
    const before = result.slice(0, position);
    const separator = before === "" || before.endsWith("\n") ? "" : newline;
    result = before + separator + line + result.slice(position);
  }
  return result;
}

/** Lists source, MDX, CSS, Sass, and Less files, and no generated folders. */
function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (
          !SKIPPED_FOLDERS.has(entry.name) &&
          (!entry.name.startsWith(".") || entry.name === ".storybook")
        ) {
          visit(path);
        }
      } else if (entry.isFile() && REWRITTEN_FILE.test(entry.name)) {
        files.push(path);
      }
    }
  };
  if (existsSync(root)) visit(root);
  return files;
}

// Checks

/** Vitest reports a missing module of its own setup with the second text. */
const STALE_MODULE =
  /Failed to (?:fetch dynamically imported module|import test file)/;

/**
 * Vite may rebuild its dependency cache during the first run, and then the
 * browser asks for a file that no longer exists. A second run finds the new one.
 */
export function hasStaleModule({
  stdout,
  stderr,
}: Pick<CommandOutput, "stdout" | "stderr">): boolean {
  return STALE_MODULE.test(stripVTControlCharacters(`${stdout}\n${stderr}`));
}

/**
 * Runs ESLint and the story tests on the files in the `ui` folder. A Storybook
 * without Vite has only the first of the two.
 */
async function runChecks(
  promoted: readonly string[],
  paths: ResolvedProjectPaths,
  deps: PromoteDeps,
): Promise<void> {
  const run = deps.runCommand ?? runCommand;
  const log = deps.log ?? ((message: string) => console.error(message));
  const [command, ...prefix] = findRunner(paths.appDir);
  const files = promoted.map((file) => displayPath(paths, file));
  const hasStoryTests = findStorybookWithoutVite(paths.appDir) === null;
  for (const [step, label, canRetry, args] of [
    [
      "eslint",
      "ESLint",
      false,
      ["eslint", ...files.filter((file) => SCRIPT_FILE.test(file))],
    ],
    [
      "story-tests",
      "The story tests",
      true,
      [
        "storybook",
        "tools",
        "test",
        "run",
        ...(deps.noAttach ? ["--no-attach"] : []),
        ...files.filter((file) => LOADED_STORY.test(file)),
      ],
    ],
  ] as const) {
    if (step === "story-tests" && !hasStoryTests) continue;
    const line = [command, ...prefix, ...args].join(" ");
    const start = () =>
      run(command, [...prefix, ...args], { cwd: paths.appDir });
    deps.onStep?.(step);
    log(`Running ${line}`);
    let output = await start();
    if (canRetry && failed(output) && hasStaleModule(output)) {
      log(`The browser could not load a module. Running ${line} again`);
      output = await start();
    }
    if (failed(output)) {
      throw new CommandFailure(
        1,
        errorDiagnostic(
          "promote.checks-failed",
          `${label} failed on the promoted files, so Design-Kit undid the change.\n${describeOutput(output)}`,
        ),
      );
    }
  }
}

/** The start of a command that runs a package of the project. */
export function findRunner(appDir: string): [string, ...string[]] {
  const manager = detectPackageManager(appDir);
  return localRunner(manager, manager === "yarn" && isYarnClassic(appDir));
}

function localRunner(
  manager: PackageManager,
  yarnClassic: boolean,
): [string, ...string[]] {
  switch (manager) {
    case "pnpm":
      return ["pnpm", "--config.verify-deps-before-run=false", "exec"];
    case "yarn":
      // `yarn storybook` would run the "storybook" script that init adds, not
      // the binary. In Yarn 1, `--` stops `yarn exec` from reading the flags of
      // the binary, and `--silent` keeps the Yarn banner out of the output.
      return yarnClassic
        ? ["yarn", "--silent", "exec", "--"]
        : ["yarn", "exec"];
    case "bun":
      return ["bunx", "--no-install"];
    case "npm":
      return ["npx", "--no", "--"];
  }
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder + sep);
}
