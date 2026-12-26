import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  applyEdits,
  createScanner,
  type Edit,
  findNodeAtLocation,
  type Node as JsonNode,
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
  besideStyle,
  fileSpecifiers,
  MDX_FILE,
  SCRIPT_FILE,
  withoutQuery,
} from "../core/imports";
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
  createProjectImports,
  findImportedFile,
  isFallbackStory,
  openStories,
  type ProjectImports,
  relativeSpecifier,
  setStoryStatus,
  STATUS_TAGS,
  type TextEdit,
  withoutScriptExtension,
} from "../core/stories";
import {
  findVitestConfig,
  registersStoryProject,
  registersVitestAddon,
} from "../core/story-tests";
import {
  type CommandOutput,
  FileTransaction,
  type FileTransactionOptions,
  type RunCommand,
  runCommand,
} from "../core/transaction";
import {
  approvalPath,
  formatApproval,
  hashSource,
  readApprovalFiles,
} from "../review/approval-file";
import type { ApprovalFile } from "../review/contract";
import { findStories, LOADED_STORY } from "../vitest/story-coverage";
import { readMetaTags, StoryMetaError } from "../vitest/story-meta";
import {
  CommandFailure,
  createResult,
  describeOutput,
  displayPath,
  errorDiagnostic,
  failed,
  isExcluded,
  loadProject,
  PLAIN_NAME,
  recoverFirst,
  refuse,
  rollBack,
} from "./add";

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

const COMPONENT_NAME = /^[A-Za-z0-9][\w-]*$/;
const REWRITTEN_FILE = /\.([cm]?[jt]sx?|mdx|css)$/;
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
 * import. A failure restores every file.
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
  if (!recoverFirst(options, result)) return refuse(result, 1);
  const project = loadProject(options.cwd);
  if ("diagnostic" in project) return refuse(result, 2, project.diagnostic);

  const { paths } = project;
  const imports = createProjectImports(paths, project.components);
  const names: string[] = [];
  const inPlace = new Set<string>();
  for (const name of new Set(options.components)) {
    const approved = join(paths.ui, `${name}.tsx`);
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
    ...deps.transaction,
  });
  try {
    deps.onStep?.("move");
    const plan = await planPromotion(selection, paths, imports);
    result.moved = plan.moves.map(({ from, to }) => ({
      from: displayPath(paths, from),
      to: displayPath(paths, to),
    }));
    result.updated = [...plan.updates.keys()]
      .map((file) => displayPath(paths, file))
      .sort();
    if (options.dryRun) {
      transaction.commit();
      return result;
    }

    await deps.beforeMove?.();
    // Nothing else runs between this check and the last write.
    assertUnchanged(plan, paths);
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
    } else {
      result.diagnostics.push({
        id: "promote.checks-skipped",
        severity: "warning",
        message:
          "--skip-checks was set, so ESLint and the story tests did not run on the promoted files.",
      });
    }
    result.nextSteps.push(
      `Open a pull request with this change. The ${plan.moves.length > 0 ? "move" : "new status tag"} and its review are the approval record.`,
    );
    await deps.beforeCommit?.(change);
    transaction.commit();
    return result;
  } catch (error) {
    return rollBack(result, transaction, paths, error, {
      exitCode: 1,
      id: "promote.failed",
    });
  }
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
        fix: `${PLAIN_NAME.test(name) ? "Run" : "Create the file, then run"} "${formatDesignKitCommand(paths.appDir, `add ${name}`)}".`,
      });
      continue;
    }
    const files = siblingFiles(staysInPlace ? paths.ui : paths.draft, name);
    if (staysInPlace) selection.inPlace.set(name, files);
    else {
      selection.files.set(name, files);
      selection.collisions.push(
        ...new Set(
          files.flatMap((from) => {
            const to = join(paths.ui, basename(from));
            if (LOADED_STORY.test(to)) return findStories(to);
            return existsSync(to) ? [to] : [];
          }),
        ),
      );
    }
    selection.diagnostics.push(...checkStory(name, staysInPlace, paths));

    for (const { from, target } of draftImports(files, paths, imports)) {
      const dependency = componentOf(target, paths);
      if (dependency === name) continue;
      if (withDeps && dependency) {
        if (!queued.has(dependency)) queue.push(dependency);
        queued.add(dependency);
      } else imported.push({ name, from, target });
    }
  }

  for (const { name, from, target } of imported) {
    const dependency = componentOf(target, paths);
    if (dependency && selection.files.has(dependency)) continue;
    const shown = displayPath(paths, target);
    selection.diagnostics.push({
      ...errorDiagnostic(
        "promote.draft-dependency",
        `${basename(from)} imports ${shown}, which is still in the draft folder.`,
      ),
      file: displayPath(paths, from),
      fix: dependency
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
): Diagnostic[] {
  const base = join(staysInPlace ? paths.ui : paths.draft, name);
  const [story, other] = findStories(`${base}.tsx`);
  const file = displayPath(paths, story ?? `${base}.stories.tsx`);
  if (story === undefined) {
    return [
      {
        ...errorDiagnostic(
          staysInPlace ? "promote.missing-story" : "promote.no-story",
          `${name} has no story file.`,
        ),
        file,
        fix: `Run "${formatDesignKitCommand(paths.appDir, `add ${name}`)}".`,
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
  try {
    const tags = readMetaTags(content, file);
    const found = STATUS_TAGS.filter((tag) => tags.has(tag));
    if (staysInPlace && found.length === 1 && found[0] === "agreed") {
      diagnostics.push({
        ...errorDiagnostic(
          "promote.already-approved",
          `The story of ${name} already has the "agreed" tag, but storyCoverage.exclude still lists the component.`,
        ),
        file,
        fix: `If a person approved ${name}, remove ${displayPath(paths, join(paths.ui, `${name}.tsx`))} from storyCoverage.exclude in design-kit.json. If not, set the tag to "proposed" and ask for a review.`,
      });
    } else if (found.length !== 1 || found[0] !== "proposed") {
      notProposed(
        `The story meta of ${name} must have "proposed" as its only status tag. It has ${found.length === 0 ? "none" : found.map((tag) => `"${tag}"`).join(", ")}.`,
      );
    }
  } catch (error) {
    if (!(error instanceof StoryMetaError)) throw error;
    notProposed(
      `The status of ${name} cannot be read from its story. ${error.message}`,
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

/** Files in the draft folder that the given files import, without repeats. */
function draftImports(
  files: readonly string[],
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): { from: string; target: string }[] {
  const found = new Map<string, { from: string; target: string }>();
  for (const from of files) {
    if (!SCRIPT_FILE.test(from) && !MDX_FILE.test(from)) continue;
    for (const { text } of fileSpecifiers(readFileSync(from, "utf8"), from)) {
      const path = imports.resolve(withoutQuery(text), dirname(from));
      if (!path || !isInside(path, paths.draft)) continue;
      const target = findImportedFile(path);
      if (target && !found.has(target)) found.set(target, { from, target });
    }
  }
  return [...found.values()];
}

/** The draft component that a file belongs to, or null for a shared file. */
function componentOf(file: string, paths: ResolvedProjectPaths): string | null {
  if (dirname(file) !== paths.draft) return null;
  const name = basename(file).split(".", 1)[0]!;
  return existsSync(draftFile(paths, name)) ? name : null;
}

function siblingFiles(folder: string, name: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter(
      (entry) => !entry.isDirectory() && entry.name.startsWith(`${name}.`),
    )
    .map((entry) => join(folder, entry.name))
    .sort();
}

function draftFile(paths: ResolvedProjectPaths, name: string): string {
  return join(paths.draft, `${name}.tsx`);
}

/**
 * `storybook tools test run` needs the addon in .storybook/main.* and its
 * project in a Vitest config. Returns an error for the part that is missing.
 */
export function findMissingTestSetup(
  paths: ResolvedProjectPaths,
): Diagnostic | null {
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

/** How long the plan may keep the review server from other requests. */
const MAX_TURN_MS = 25;

async function planPromotion(
  selection: Selection,
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): Promise<PromotionPlan> {
  const targets = new Map(
    [...selection.files.values()]
      .flat()
      .map((from) => [from, join(paths.ui, basename(from))] as const),
  );
  const rewrite = createImportRewriter(targets, paths, imports);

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
  /** Applies one more change to a file. */
  const update = (file: string, change: (content: string) => string): void => {
    const bytes = sources.get(file) ?? readFileSync(file);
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
    for (const story of findStories(join(paths.ui, `${name}.tsx`))) {
      update(story, (content) => setStoryStatus(content, "agreed", story));
    }
  }

  const index = join(paths.ui, "index.ts");
  if (existsSync(index)) {
    update(index, (content) =>
      addIndexExports(content, [...selection.files.keys()]),
    );
  }

  const changes = new Map<string, FileChange>();
  const addChange = (from: string, to: string, content: string | Buffer) =>
    changes.set(displayPath(paths, from), {
      path: displayPath(paths, to),
      before: hashSource(sources.get(from)!),
      after: hashSource(Buffer.from(content)),
    });
  for (const { from, to, content } of moves) addChange(from, to, content);
  for (const [file, content] of updates) addChange(file, file, content);
  const { approvals } = await readApprovalFiles(paths.appDir);
  for (const approval of Object.values(approvals)) {
    const files = followChanges(approval.files, changes);
    if (files === null) continue;
    const file = join(paths.appDir, approvalPath(approval.item)!);
    update(file, () => formatApproval({ ...approval, files }));
  }

  const promoted = [
    ...selection.files.keys(),
    ...selection.inPlace.keys(),
  ].flatMap((name) =>
    [paths.ui, paths.draft].map((folder) =>
      displayPath(paths, join(folder, `${name}.tsx`)),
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

/** What the promotion does to one file, with the hashes of its content. */
interface FileChange {
  /** The path after the promotion. */
  path: string;
  before: string;
  after: string;
}

/**
 * The files of an approval after the promotion. Only Design-Kit changes them, so
 * the approval still counts. Null when it has none of the changed files, or when
 * one of them was not the approved version before.
 */
function followChanges(
  files: ApprovalFile["files"],
  changes: ReadonlyMap<string, FileChange>,
): ApprovalFile["files"] | null {
  const changed = Object.entries(files).filter(([path]) => changes.has(path));
  if (
    changed.length === 0 ||
    changed.some(([path, hash]) => changes.get(path)!.before !== hash)
  ) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(files)
      .map(([path, hash]) => {
        const change = changes.get(path);
        return change ? [change.path, change.after] : [path, hash];
      })
      .sort(([a = ""], [b = ""]) => (a < b ? -1 : 1)),
  );
}

/**
 * The plan takes a while, and it lets other work run. A file that someone saved
 * since then would lose that change.
 */
function assertUnchanged(
  { moves, sources }: PromotionPlan,
  paths: ResolvedProjectPaths,
): void {
  const changed = [...sources].flatMap(([file, bytes]) =>
    existsSync(file) && readFileSync(file).equals(bytes) ? [] : [file],
  );
  const created = moves.flatMap(({ to }) => (existsSync(to) ? [to] : []));
  if (changed.length + created.length === 0) return;
  throw new CommandFailure(1, {
    ...errorDiagnostic(
      "promote.files-changed",
      `${[...changed, ...created].map((file) => displayPath(paths, file)).join(", ")} changed while Design-Kit prepared the move, so nothing moved.`,
    ),
    fix: "Try again.",
  });
}

/**
 * Removes components from `storyCoverage.exclude` in the text of
 * design-kit.json, because the story coverage check fails for an entry that has
 * a story. An empty list goes away together with its key. A list without
 * comments goes on one line when it fits, as Prettier formats it.
 */
function removeExcludes(text: string, files: readonly string[]): string {
  const isPromoted = ({ value }: JsonNode) =>
    files.includes(posix.normalize(String(value).replaceAll("\\", "/")));
  let result = text;
  for (;;) {
    const root = parseTree(result, [], { allowTrailingComma: true });
    const list = root && findNodeAtLocation(root, ["storyCoverage", "exclude"]);
    const items = list?.children ?? [];
    const index = items.findIndex(isPromoted);
    if (index === -1) {
      return result === text
        ? text
        : joinShortArrays(result, ["storyCoverage", "exclude"]);
    }
    if (items.every(isPromoted)) {
      // `exclude` is the only key that the schema allows in `storyCoverage`.
      const properties = root!.children!;
      return removeChild(
        result,
        properties,
        properties.findIndex(
          ({ children }) => children?.[0]?.value === "storyCoverage",
        ),
      );
    }
    result = removeChild(result, items, index);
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

/**
 * Deletes one item of an array or one property of an object, with its comma and
 * the comments after it on its line. It keeps every other comment, and the line
 * break that ends a `//` comment. `modify` from jsonc-parser also deletes the
 * comments before the item, and it breaks a one-line array when it removes the
 * last item.
 */
function removeChild(
  text: string,
  children: readonly JsonNode[],
  index: number,
): string {
  const { offset, length, parent } = children[index]!;
  const previous = children[index - 1];
  const gapStart = previous
    ? previous.offset + previous.length
    : parent!.offset + 1;
  const gap = readGap(text, gapStart, offset);
  const after = readGap(text, offset + length);

  const edits: Edit[] = [];
  const remove = (from: number, to: number) =>
    edits.push({ offset: from, length: to - from, content: "" });

  let start = offset;
  if (!after.comma || after.comma.line > 0) {
    // The comma before the item goes when no comma follows, or when the list
    // starts its lines with commas.
    const isAdjacent =
      gap.comma !== undefined &&
      text.slice(gap.comma.offset + 1, offset).trim() === "";
    if (isAdjacent) start = gap.comma!.offset;
    else if (!after.comma && gap.comma) {
      remove(gap.comma.offset, gap.comma.offset + 1);
    }
    if (after.comma && !isAdjacent) {
      const { offset: comma } = after.comma;
      remove(
        comma,
        comma + 1 + /^[ \t]*/.exec(text.slice(comma + 1))![0].length,
      );
    }
  }

  const before = /(\r?\n)?[ \t]*$/.exec(text.slice(0, start))!;
  const lineBreak = before[1] ?? "";
  if (lineBreak && after.endsLine) {
    // The item has its own line. The line break after it stays.
    remove(before.index, after.end);
  } else if (after.comma?.line === 0) {
    remove(start, after.end);
  } else {
    const endsComment = gap.commentBreaks.has(before.index);
    remove(before.index + (endsComment ? lineBreak.length : 0), after.end);
  }
  return applyEdits(text, edits);
}

interface Gap {
  /** The first comma, and the number of line breaks before it. */
  comma?: { offset: number; line: number };
  /**
   * End of what belongs to the item before the gap: spaces, comments, and its
   * comma, all on the line of that item. A comment between the comma and
   * another item on the same line belongs to the other item.
   */
  end: number;
  /** True when a line break is at `end`. */
  endsLine: boolean;
  /** Offsets of the line breaks that end a `//` comment. */
  commentBreaks: Set<number>;
}

/** Reads the text between two items, up to `limit` or the next value. */
function readGap(text: string, start: number, limit = text.length): Gap {
  const scanner = createScanner(text, false);
  scanner.setPosition(start);
  const gap: Gap = {
    end: start,
    endsLine: false,
    commentBreaks: new Set(),
  };
  let line = 0;
  let afterLineComment = false;
  for (;;) {
    scanner.scan();
    const offset = scanner.getTokenOffset();
    const end = offset + scanner.getTokenLength();
    // getTokenValue() is empty for a comma or a bracket.
    const token = text.slice(offset, end);
    // The token at the end of the text is empty.
    if (token === "" || offset >= limit) return gap;

    const isLineComment = token.startsWith("//");
    if (/^[\r\n]/.test(token)) {
      if (line === 0) Object.assign(gap, { end: offset, endsLine: true });
      if (afterLineComment) gap.commentBreaks.add(offset);
      line += 1;
    } else if (token === ",") {
      gap.comma = { offset, line };
      if (line === 0) gap.end = end;
    } else if (isLineComment || token.startsWith("/*")) {
      if (line === 0 && !gap.comma) gap.end = end;
      line += token.split("\n").length - 1;
    } else if (/^[ \t]/.test(token)) {
      // Spaces before a bracket stay, and spaces after the comma go.
      if (line === 0 && gap.comma && gap.end === offset) gap.end = end;
    } else {
      return gap;
    }
    afterLineComment = isLineComment;
  }
}

type ImportRewriter = (content: string, from: string, to: string) => string;

/**
 * Returns a function that updates the import paths of one file that moves from
 * `from` to `to`. A file that stays has the same path twice. Alias imports
 * stay aliases, and relative imports stay relative.
 */
function createImportRewriter(
  targets: ReadonlyMap<string, string>,
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): ImportRewriter {
  // Imports leave out script extensions, so the lookup does too.
  const moved = new Map(
    [...targets].flatMap(([from, to]) => [
      [from, to] as const,
      [withoutScriptExtension(from), withoutScriptExtension(to)] as const,
    ]),
  );

  const nextSpecifier = (text: string, from: string, to: string): string => {
    const path = withoutQuery(text);
    const query = text.slice(path.length);
    const isBeside = besideStyle(path, from) !== null;
    const at = (folder: string) =>
      isBeside ? join(folder, path) : imports.resolve(path, folder);
    const target = at(dirname(from));
    if (!target) return text;
    const base = withoutScriptExtension(target);
    const extension = target.slice(base.length);
    const exact = moved.get(target);
    const next = exact ?? moved.get(base);
    if (isBeside || path.startsWith(".")) {
      const destination = next ? next + (exact ? "" : extension) : target;
      // Two files that move together keep the import between them.
      if (at(dirname(to)) === destination) return text;
      return relativeSpecifier(dirname(to), destination) + query;
    }
    if (!next) return text;
    let file = basename(next) + (exact ? "" : extension);
    // An alias such as "Widget" may name a file whose extension it leaves out.
    const stem = withoutScriptExtension(file);
    if (!path.endsWith(file.slice(stem.length))) file = stem;
    return imports.specifier("ui", file, dirname(to)) + query;
  };

  return (content, from, to) => {
    // A tsconfig alias may have any name, so the text alone does not show
    // whether a file imports a promoted component.
    const edits: TextEdit[] = fileSpecifiers(content, from).flatMap(
      ({ text, start, end }) => {
        const next = nextSpecifier(text, from, to);
        return next === text ? [] : [{ start, end, text: next }];
      },
    );
    return applyTextEdits(content, edits);
  };
}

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

/** Lists source, MDX, and CSS files. Generated folders are left out. */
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
function hasStaleModule({ stdout, stderr }: CommandOutput): boolean {
  return STALE_MODULE.test(stripVTControlCharacters(`${stdout}\n${stderr}`));
}

/** Runs ESLint and the story tests on the files in the `ui` folder. */
async function runChecks(
  promoted: readonly string[],
  paths: ResolvedProjectPaths,
  deps: PromoteDeps,
): Promise<void> {
  const run = deps.runCommand ?? runCommand;
  const log = deps.log ?? ((message: string) => console.error(message));
  const manager = detectPackageManager(paths.appDir);
  const [command, ...prefix] = localRunner(
    manager,
    manager === "yarn" && isYarnClassic(paths.appDir),
  );
  const files = promoted.map((file) => displayPath(paths, file));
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
    const line = [command, ...prefix, ...args].join(" ");
    const start = () =>
      run(command!, [...prefix, ...args], { cwd: paths.appDir });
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
          `${label} failed on the promoted files, so every file is back to its old state.\n${describeOutput(output)}`,
        ),
      );
    }
  }
}

/** Command that runs a package that the project has installed. */
function localRunner(manager: PackageManager, yarnClassic: boolean): string[] {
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
