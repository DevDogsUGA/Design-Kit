import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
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
import type * as TsMorph from "ts-morph";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { joinShortArrays, validateDesignKitConfig } from "../core/config";
import {
  detectPackageManager,
  type PackageManager,
  type ResolvedProjectPaths,
} from "../core/paths";
import {
  applyTextEdits,
  createProjectImports,
  findImportedFile,
  hasSyntaxErrors,
  isFallbackStory,
  type ModuleSpecifier,
  moduleSpecifiers,
  openStories,
  type ProjectImports,
  relativeSpecifier,
  setStoryStatus,
  STATUS_TAGS,
  type TextEdit,
  withoutScriptExtension,
} from "../core/stories";
import {
  type CommandOutput,
  FileTransaction,
  type FileTransactionOptions,
  type RunCommand,
  runCommand,
} from "../core/transaction";
import { findStories, LOADED_STORY } from "../vitest/story-coverage";
import { readMetaTags, StoryMetaError } from "../vitest/story-meta";
import {
  CommandFailure,
  createResult,
  describeOutput,
  displayPath,
  errorDiagnostic,
  failed,
  foldersUpToGitRoot,
  isExcluded,
  loadProject,
  PLAIN_NAME,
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

/** Replacements for child processes in tests. */
export interface PromoteDeps {
  runCommand?: RunCommand;
  /** Progress messages. Default: stderr. */
  log?: (message: string) => void;
  transaction?: FileTransactionOptions;
}

const COMPONENT_NAME = /^[A-Za-z0-9][\w-]*$/;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const MDX_FILE = /\.mdx$/;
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
 * list. A failure restores every file.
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

  const transaction = new FileTransaction(deps.transaction);
  try {
    const plan = planPromotion(selection, paths, imports);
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

    transaction.snapshot(
      paths.draft,
      paths.ui,
      paths.configFile,
      ...plan.updates.keys(),
    );
    for (const { from, to, content } of plan.moves) {
      transaction.move(from, to, content);
    }
    for (const [file, content] of plan.updates) {
      transaction.write(file, content);
    }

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
        fix: `${PLAIN_NAME.test(name) ? "Run" : "Create the file, then run"} "npx --no design-kit add ${name}".`,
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
        ? `Ask for a review of ${dependency}, then run "npx --no design-kit promote ${name} --with-deps".`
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
        fix: `Run "npx --no design-kit add ${name}".`,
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
    for (const { text } of specifiersOf(readFileSync(from, "utf8"), from)) {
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

let tsMorphCache: typeof TsMorph | undefined;

function loadTsMorph(): typeof TsMorph {
  return (tsMorphCache ??= createRequire(import.meta.url)(
    "ts-morph",
  ) as typeof TsMorph);
}

/**
 * `storybook tools test run` needs the addon in .storybook/main.* and its
 * project in a Vitest config. Returns an error for the part that is missing.
 */
function findMissingTestSetup(paths: ResolvedProjectPaths): Diagnostic | null {
  const hasConfig = (
    folder: string,
    pattern: RegExp,
    kind: "storybook" | "vitest",
  ) =>
    existsSync(folder) &&
    readdirSync(folder).some(
      (name) =>
        pattern.test(name) && registersStoryTests(join(folder, name), kind),
    );
  if (
    !hasConfig(
      join(paths.appDir, ".storybook"),
      /^main\.[cm]?[jt]sx?$/,
      "storybook",
    )
  ) {
    return {
      ...errorDiagnostic(
        "promote.tests-unavailable",
        "@storybook/addon-vitest is not registered in .storybook/main.*, so the story tests cannot run. Nothing was promoted.",
      ),
      fix: 'Run "npx --no design-kit init".',
    };
  }
  // The addon also looks for a Vitest config in the folders above the app.
  if (
    !foldersUpToGitRoot(paths.appDir).some((folder) =>
      hasConfig(folder, /^(vitest|vite)\.config\.[cm]?[jt]s$/, "vitest"),
    )
  ) {
    return {
      ...errorDiagnostic(
        "promote.tests-unavailable",
        "No Vitest config has a storybook project, so the story tests cannot run. Nothing was promoted.",
      ),
      fix: 'Run "npx --no design-kit init", or add createStorybookTestProject({ rootDir: import.meta.dirname }) from "@devdogsuga/design-kit/vitest" to test.projects in vitest.config.ts.',
    };
  }
  return null;
}

/**
 * Looks for the addon in the exported Storybook or Vitest config, and in the
 * local files that this config imports. A package.json entry or an unused string
 * constant does not register it.
 */
function registersStoryTests(
  configFile: string,
  kind: "storybook" | "vitest",
): boolean {
  const { ts } = loadTsMorph();
  const seenFiles = new Set<string>();
  const checkFile = (filePath: string, isImported = false): boolean => {
    if (seenFiles.has(filePath)) return false;
    seenFiles.add(filePath);
    const code = readFileSync(filePath, "utf8");
    const source = ts.createSourceFile(
      filePath,
      code,
      ts.ScriptTarget.Latest,
      true,
    );
    const bindings = new Map<string, TsNode>();
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer) {
            bindings.set(declaration.name.text, declaration.initializer);
          }
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name) {
        bindings.set(statement.name.text, statement);
      }
    }
    const localImports = new Map<string, string>();
    const importedVitestPlugins = new Set<string>();
    const importedDesignKitFactories = new Set<string>();
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        continue;
      }
      const mod = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause) continue;
      if (mod.startsWith(".")) {
        const target = findImportedFile(resolve(dirname(filePath), mod));
        const names =
          clause.namedBindings && ts.isNamedImports(clause.namedBindings)
            ? clause.namedBindings.elements.map(({ name }) => name)
            : clause.namedBindings
              ? [clause.namedBindings.name]
              : [];
        for (const name of [clause.name, ...names]) {
          if (target && name) localImports.set(name.text, target);
        }
      }
      if (mod === "@storybook/addon-vitest/vitest-plugin") {
        if (clause.name) importedVitestPlugins.add(clause.name.text);
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            importedVitestPlugins.add(spec.name.text);
          }
        }
      }
      if (
        mod === "@devdogsuga/design-kit/storybook" ||
        mod === "@devdogsuga/design-kit/vitest"
      ) {
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            const orig = spec.propertyName?.text ?? spec.name.text;
            if (
              (kind === "storybook" && orig === "createStorybookMain") ||
              (kind === "vitest" && orig === "createStorybookTestProject")
            ) {
              importedDesignKitFactories.add(spec.name.text);
            }
          }
        }
      }
    }

    // The config may use any export of a file that it imports.
    const exported = isImported ? source : findDefaultExport(ts, source);
    if (!exported) return false;

    const unwrap = (node: TsNode, seen = new Set<TsNode>()): TsNode => {
      let current = node;
      while (true) {
        if (seen.has(current)) return current;
        seen.add(current);
        if (
          ts.isParenthesizedExpression(current) ||
          ts.isAsExpression(current) ||
          ts.isSatisfiesExpression(current)
        ) {
          current = current.expression;
          continue;
        }
        if (ts.isIdentifier(current) && bindings.has(current.text)) {
          current = bindings.get(current.text)!;
          continue;
        }
        return current;
      }
    };

    const readProp = (
      obj: TsNode,
      key: string,
      seen = new Set<TsNode>(),
    ): TsNode | undefined => {
      const target = unwrap(obj, new Set(seen));
      if (!ts.isObjectLiteralExpression(target) || seen.has(target)) {
        return undefined;
      }
      seen.add(target);
      let found: TsNode | undefined;
      for (const prop of target.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const fromSpread = readProp(prop.expression, key, new Set(seen));
          if (fromSpread !== undefined) found = fromSpread;
          continue;
        }
        if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === key) found = prop.name;
          continue;
        }
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = prop.name;
        const text =
          ts.isIdentifier(name) || ts.isStringLiteralLike(name)
            ? name.text
            : null;
        if (text === key) found = prop.initializer;
      }
      return found;
    };

    const isVitestAddonString = (node: TsNode): boolean => {
      const current = unwrap(node);
      return (
        ts.isStringLiteralLike(current) &&
        current.text === "@storybook/addon-vitest"
      );
    };

    const visitAddonEntry = (
      node: TsNode,
      seen = new Set<TsNode>(),
    ): boolean => {
      const current = unwrap(node, new Set(seen));
      if (seen.has(current)) return false;
      seen.add(current);
      if (isVitestAddonString(current)) return true;
      if (ts.isObjectLiteralExpression(current)) {
        const nameProp = readProp(current, "name");
        return (
          nameProp !== undefined && visitAddonEntry(nameProp, new Set(seen))
        );
      }
      if (ts.isCallExpression(current)) {
        // Such as dirname(require.resolve("@storybook/addon-vitest/package.json")).
        return current.arguments.some((arg) => {
          const value = unwrap(arg);
          return (
            (ts.isStringLiteralLike(value) &&
              value.text === "@storybook/addon-vitest/package.json") ||
            isVitestAddonString(value) ||
            (ts.isCallExpression(value) &&
              visitAddonEntry(value, new Set(seen)))
          );
        });
      }
      return false;
    };

    /** A Vitest project whose `test.name` is "storybook". */
    const isNamedStorybook = (node: TsNode): boolean => {
      const test = readProp(node, "test");
      const name = test && readProp(test, "name");
      const label = name && (readProp(name, "label") ?? name);
      const value = label && unwrap(label);
      return (
        value !== undefined &&
        ts.isStringLiteralLike(value) &&
        value.text === "storybook"
      );
    };

    const visitAddons = (node: TsNode, seen = new Set<TsNode>()): boolean => {
      const current = unwrap(node, new Set(seen));
      if (seen.has(current)) return false;
      seen.add(current);
      if (ts.isArrayLiteralExpression(current)) {
        return current.elements.some((element) =>
          ts.isSpreadElement(element)
            ? visitAddons(element.expression, seen)
            : visitAddonEntry(element, seen),
        );
      }
      if (ts.isConditionalExpression(current)) {
        return [current.whenTrue, current.whenFalse].some((branch) =>
          visitAddons(branch, new Set(seen)),
        );
      }
      // Such as ["@storybook/addon-vitest", isCi && "other"].filter(Boolean).
      return (
        ts.isCallExpression(current) &&
        ts.isPropertyAccessExpression(current.expression) &&
        current.expression.name.text === "filter" &&
        visitAddons(current.expression.expression, seen)
      );
    };

    const visit = (node: TsNode, seen = new Set<TsNode>()): boolean => {
      const current = unwrap(node, new Set(seen));
      if (seen.has(current)) return false;
      seen.add(current);
      if (ts.isCallExpression(current)) {
        const callee = current.expression;
        if (
          ts.isIdentifier(callee) &&
          (importedDesignKitFactories.has(callee.text) ||
            (kind === "storybook" && callee.text === "createStorybookMain") ||
            (kind === "vitest" &&
              (callee.text === "createStorybookTestProject" ||
                importedVitestPlugins.has(callee.text))))
        ) {
          return true;
        }
        // Such as kit.createStorybookTestProject() for a namespace import.
        if (
          ts.isPropertyAccessExpression(callee) &&
          (kind === "storybook"
            ? ["createStorybookMain"]
            : ["createStorybookTestProject", "storybookTest"]
          ).includes(callee.name.text)
        ) {
          return true;
        }
      }
      if (ts.isIdentifier(current)) {
        const target = localImports.get(current.text);
        return target !== undefined && checkFile(target, true);
      }
      if (kind === "storybook" && ts.isObjectLiteralExpression(current)) {
        const addonsProp = readProp(current, "addons");
        if (addonsProp !== undefined) return visitAddons(addonsProp, seen);
        // Such as { ...createStorybookMain(), viteFinal }.
        return current.properties.some(
          (property) =>
            ts.isSpreadAssignment(property) && visit(property.expression, seen),
        );
      }
      if (kind === "vitest" && isNamedStorybook(current)) return true;
      if (
        kind === "vitest" &&
        ts.isStringLiteralLike(current) &&
        /^vite(st)?\.[\w.-]*config[\w.-]*\.[cm]?[jt]s$/.test(
          basename(current.text),
        )
      ) {
        // `test.projects` may name the config file of a project.
        const target = resolve(dirname(filePath), current.text);
        return existsSync(target) && checkFile(target);
      }
      let found = false;
      ts.forEachChild(current, (child) => {
        if (!found && visit(child, seen)) found = true;
      });
      return found;
    };

    return visit(exported);
  };
  return checkFile(configFile);
}

type TsNode = TsMorph.ts.Node;

function findDefaultExport(
  ts: typeof TsMorph.ts,
  source: TsMorph.ts.SourceFile,
): TsMorph.ts.Expression | null {
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      return statement.expression;
    }
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      statement.expression.left.getText(source) === "module.exports"
    ) {
      return statement.expression.right;
    }
  }
  return null;
}

// Plan

interface PromotionPlan {
  moves: { from: string; to: string; content: string | Buffer }[];
  /** New text of files that stay where they are. */
  updates: Map<string, string>;
}

function planPromotion(
  selection: Selection,
  paths: ResolvedProjectPaths,
  imports: ProjectImports,
): PromotionPlan {
  const targets = new Map(
    [...selection.files.values()]
      .flat()
      .map((from) => [from, join(paths.ui, basename(from))] as const),
  );
  const rewrite = createImportRewriter(targets, paths, imports);

  const moves = [...targets].map(([from, to]) => {
    if (!REWRITTEN_FILE.test(from)) {
      return { from, to, content: readFileSync(from) };
    }
    const content = rewrite(readFileSync(from, "utf8"), from, to);
    return {
      from,
      to,
      content: LOADED_STORY.test(from)
        ? setStoryStatus(content, "agreed", from)
        : content,
    };
  });

  const updates = new Map<string, string>();
  const files = new Set([
    ...sourceFiles(paths.appDir),
    ...sourceFiles(paths.draft),
    ...sourceFiles(paths.ui),
  ]);
  for (const file of files) {
    if (targets.has(file)) continue;
    const content = readFileSync(file, "utf8");
    const next = rewrite(content, file, file);
    if (next !== content) updates.set(file, next);
  }

  for (const name of selection.inPlace.keys()) {
    // The story may also import a draft that moves.
    for (const story of findStories(join(paths.ui, `${name}.tsx`))) {
      updates.set(
        story,
        setStoryStatus(
          updates.get(story) ?? readFileSync(story, "utf8"),
          "agreed",
          story,
        ),
      );
    }
  }

  const index = join(paths.ui, "index.ts");
  if (existsSync(index)) {
    const content = readFileSync(index, "utf8");
    const next = addIndexExports(updates.get(index) ?? content, [
      ...selection.files.keys(),
    ]);
    if (next !== content) updates.set(index, next);
  }

  const config = readFileSync(paths.configFile, "utf8");
  const nextConfig = removeExcludes(
    config,
    [...selection.files.keys(), ...selection.inPlace.keys()].flatMap((name) =>
      [paths.ui, paths.draft].map((folder) =>
        displayPath(paths, join(folder, `${name}.tsx`)),
      ),
    ),
  );
  if (nextConfig !== config) {
    assertValidConfig(nextConfig, displayPath(paths, paths.configFile));
    updates.set(paths.configFile, nextConfig);
  }
  return { moves, updates };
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
    const target = imports.resolve(path, dirname(from));
    if (!target) return text;
    const base = withoutScriptExtension(target);
    const extension = target.slice(base.length);
    const exact = moved.get(target);
    const next = exact ?? moved.get(base);
    if (path.startsWith(".")) {
      const destination = next ? next + (exact ? "" : extension) : target;
      // Two files that move together keep the import between them.
      if (imports.resolve(path, dirname(to)) === destination) return text;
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
    const edits: TextEdit[] = specifiersOf(content, from).flatMap(
      ({ text, start, end }) => {
        const next = nextSpecifier(text, from, to);
        return next === text ? [] : [{ start, end, text: next }];
      },
    );
    return applyTextEdits(content, edits);
  };
}

/** Finds import paths in a script, MDX, or CSS file. */
function specifiersOf(content: string, file: string): ModuleSpecifier[] {
  if (SCRIPT_FILE.test(file)) return moduleSpecifiers(content, file);
  if (MDX_FILE.test(file)) {
    return mdxModuleBlocks(content).flatMap(({ text, start: offset }) =>
      moduleSpecifiers(text, "block.tsx").map((specifier) => ({
        text: specifier.text,
        start: offset + specifier.start,
        end: offset + specifier.end,
      })),
    );
  }
  const pattern =
    /(@(?:import|reference|config|plugin|source)\s+(?:url\(\s*)?|\burl\(\s*)(["'])(\.{1,2}\/[^"'\n]+)\2/g;
  return [...content.matchAll(pattern)].map((match) => {
    const start = match.index + match[1]!.length + 1;
    return { text: match[3]!, start, end: start + match[3]!.length };
  });
}

/** Opens fenced code. The fence may be inside a quote or a list item. */
const MDX_FENCE = /^((?:\s|>|[-*+]\s|\d+[.)]\s)*)(`{3,}(?=[^`]*$)|~{3,})/;

function blockquoteDepth(prefix: string): number {
  let count = 0;
  for (const ch of prefix) if (ch === ">") count += 1;
  return count;
}

function leadingQuoteDepth(line: string): number {
  const match = /^[\s>]*/.exec(line)?.[0] ?? "";
  return blockquoteDepth(match);
}

/**
 * Finds the import and export blocks of an MDX file. As in MDX, a block starts
 * at the beginning of a line and ends at the first blank line before which it
 * is valid code. Fenced code and MDX `{/* ... *\/}` comments are left out.
 */
function mdxModuleBlocks(content: string): { text: string; start: number }[] {
  const lines = content.match(/[^\n]*(?:\n|$)/g) ?? [];
  const blocks: { text: string; start: number }[] = [];
  let fence: { marker: string; quoteDepth: number } | null = null;
  let commentState: "none" | "comment" | "closing" = "none";
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineStart = start;
    start += line.length;

    if (commentState === "comment") {
      const endIdx = line.indexOf("*/");
      if (endIdx !== -1) {
        commentState = line.slice(endIdx + 2).includes("}")
          ? "none"
          : "closing";
      }
      continue;
    }
    if (commentState === "closing") {
      if (line.includes("}")) commentState = "none";
      continue;
    }

    if (fence) {
      if (fence.quoteDepth > 0 && leadingQuoteDepth(line) < fence.quoteDepth) {
        fence = null;
      } else {
        const closing = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
        if (closing?.startsWith(fence.marker)) fence = null;
        continue;
      }
    }

    const fenceMatch = MDX_FENCE.exec(line);
    if (fenceMatch) {
      fence = {
        marker: fenceMatch[2]!,
        quoteDepth: blockquoteDepth(fenceMatch[1]!),
      };
      continue;
    }

    const commentOpen = /^\s*\{\s*\/\*/.exec(line);
    if (commentOpen) {
      const afterOpen = line.slice(commentOpen[0].length);
      const endIdx = afterOpen.indexOf("*/");
      if (endIdx === -1) {
        commentState = "comment";
      } else if (!afterOpen.slice(endIdx + 2).includes("}")) {
        commentState = "closing";
      }
      continue;
    }

    if (!/^(?:import|export)\b/.test(line)) continue;

    let text = line;
    let first: { text: string; index: number } | undefined;
    let end = index + 1;
    for (; end < lines.length; end += 1) {
      if (lines[end]!.trim() === "" || MDX_FENCE.test(lines[end]!)) {
        first ??= { text, index: end };
        if (!hasSyntaxErrors(text, "block.tsx")) break;
      }
      text += lines[end]!;
    }
    if (end === lines.length && first && hasSyntaxErrors(text, "block.tsx")) {
      // It is not code, so the rest of the file is not part of it.
      text = first.text;
      end = first.index;
    }
    blocks.push({ text, start: lineStart });
    start = lineStart + text.length;
    index = end - 1;
  }
  return blocks;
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

/**
 * Vite may rebuild its dependency cache during the first run, and then the
 * browser asks for a file that no longer exists. A second run finds the new one.
 */
function hasStaleModule({ stdout, stderr }: CommandOutput): boolean {
  return stripVTControlCharacters(`${stdout}\n${stderr}`).includes(
    "Failed to fetch dynamically imported module",
  );
}

/** Runs ESLint and the story tests on the files in the `ui` folder. */
async function runChecks(
  promoted: readonly string[],
  paths: ResolvedProjectPaths,
  deps: PromoteDeps,
): Promise<void> {
  const run = deps.runCommand ?? runCommand;
  const log = deps.log ?? ((message: string) => console.error(message));
  const [command, ...prefix] = localRunner(detectPackageManager(paths.appDir));
  const files = promoted.map((file) => displayPath(paths, file));
  for (const [label, canRetry, args] of [
    [
      "ESLint",
      false,
      ["eslint", ...files.filter((file) => SCRIPT_FILE.test(file))],
    ],
    [
      "The story tests",
      true,
      [
        "storybook",
        "tools",
        "test",
        "run",
        ...files.filter((file) => LOADED_STORY.test(file)),
      ],
    ],
  ] as const) {
    const line = [command, ...prefix, ...args].join(" ");
    const start = () =>
      run(command!, [...prefix, ...args], { cwd: paths.appDir });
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
function localRunner(manager: PackageManager): string[] {
  switch (manager) {
    case "pnpm":
      return ["pnpm", "--config.verify-deps-before-run=false", "exec"];
    case "yarn":
      return ["yarn", "exec"];
    case "bun":
      return ["bunx", "--no-install"];
    case "npm":
      return ["npx", "--no"];
  }
}

/** Removes a Vite query such as `?raw`. */
function withoutQuery(specifier: string): string {
  return specifier.replace(/\?.*$/, "");
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder + sep);
}
