import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  join,
  parse,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { createTwoFilesPatch } from "diff";
import { parse as parseJsonc } from "jsonc-parser";
import semver from "semver";
import type * as TsMorph from "ts-morph";
import type { CommandResult, SharedCliOptions } from "../core/cli-types";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  DesignKitConfigError,
  readDesignKitConfig,
} from "../core/config";
import {
  checkLocalDrift,
  type ConfirmFn,
  maybePromptUpgrade,
  type TerminalState,
} from "../core/notifier";
import {
  type ComponentsConfig,
  detectPackageManager,
  formatDesignKitCommand,
  readComponentsConfig,
  readConfigFile,
  resolveProjectPaths,
} from "../core/paths";
import {
  applyTextEdits,
  findImportedFile,
  moduleSpecifiers,
  type ProjectImports,
  relativeSpecifier,
  toPosixPath,
  withoutScriptExtension,
} from "../core/stories";
import { SHADCN_VERSION, STORYBOOK_VERSION } from "../core/upstream";
import { KIT_VERSION } from "../core/version";
import { createWorkingImports, type WorkingImports } from "./add";
import {
  combinedOutput,
  describeMissingUtilsImports,
  downloadCommand,
  emptyResult,
  errorMessage,
  failedResult,
  findLocalUtils,
  hasHash,
  type LocalUtils,
  missingUtilsImports,
  normalizePath,
  readManifest,
  renderManagedTemplates,
  replaceModuleSpecifier,
  runCommand,
  type RunCommandFn,
  runDoctor,
  sha256,
  SKILL_SHIMS,
  toAppPath,
} from "./doctor";
import { describeOldSetup, ProjectFiles } from "./init";

export interface UpdateOptions extends SharedCliOptions {
  /** The package.json `prepare` script passes this after each install. */
  onPrepare: boolean;
  /** Report upstream changes to installed shadcn components. */
  checkComponents: boolean;
  /** Also overwrite the components that have no local edits. */
  applyComponents: boolean;
}

/** Side effects of `update`. Tests replace them. */
export interface UpdateDeps {
  run?: RunCommandFn;
  terminal?: TerminalState;
  confirm?: ConfirmFn;
  stderr?: (text: string) => void;
  /**
   * Returns a component exactly as shadcn writes it for `add`. `spec` is what
   * `add` got for it.
   */
  fetchUpstream?: (
    name: string,
    appDir: string,
    spec: string,
  ) => Promise<string>;
}

/**
 * Brings the generated files up to date with the installed Design-Kit. It
 * never overwrites a file that someone edited.
 */
export async function runUpdate(
  options: UpdateOptions,
  deps: UpdateDeps = {},
): Promise<CommandResult> {
  const result = emptyResult("update");
  const appDir = resolve(options.cwd);
  if (
    options.onPrepare &&
    !(await shouldUpdateOnPrepare(appDir, options, deps))
  ) {
    return result;
  }

  let config: DesignKitConfig;
  let oldVersion: string;
  try {
    const old = readDesignKitConfig(appDir);
    oldVersion = old.kitVersion;
    config = migrateConfig(old);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return failedResult(result, 2, {
      id: "config.invalid",
      message: error.message,
      file: CONFIG_FILE_NAME,
    });
  }

  const stderr =
    deps.stderr ?? ((text: string) => void process.stderr.write(text));
  const files = new ProjectFiles(appDir, options.dryRun, result);
  const changed = await syncTemplates(files, config, result, stderr);
  if (changed !== null) {
    const { path, copy } = changed;
    // With the old version, the next command still says that an update is due.
    files.writeConfig({ ...config, kitVersion: oldVersion });
    return failedResult(result, 1, {
      id: "update.file-changed",
      message:
        copy === null
          ? "Someone changed the file during the update, so update stopped and left it as it is."
          : `Someone changed the file during the update, so update stopped. The file with that change is ${toPosixPath(relative(appDir, copy))}. Compare the two files.`,
      file: path,
      fix: `Run "${formatDesignKitCommand(appDir, "update")}" again.`,
    });
  }
  if (options.checkComponents || options.applyComponents) {
    await syncComponents(files, config, options, deps, result, stderr);
  }
  files.writeConfig(config);
  result.diagnostics.push(...describeOldSetup(files));

  const doctor = await runDoctor(
    // `storybook doctor` is too slow to run as part of an install.
    { ...options, strict: false, skipStorybook: options.onPrepare },
    { run: deps.run },
  );
  result.diagnostics.push(...doctor.diagnostics);
  return result;
}

/**
 * Decides whether `--on-prepare` runs the update. It reads one file at most,
 * and waits for input only when a person is at the terminal.
 */
async function shouldUpdateOnPrepare(
  appDir: string,
  options: UpdateOptions,
  deps: UpdateDeps,
): Promise<boolean> {
  const env = deps.terminal?.env ?? process.env;
  if (env.CI) return false;
  const { notice } = checkLocalDrift(appDir, { env });
  if (!notice) return false;
  return maybePromptUpgrade({
    ...deps.terminal,
    notice,
    yes: options.yes,
    json: options.json,
    confirm: deps.confirm,
    stderr: deps.stderr,
  });
}

/**
 * Only schemaVersion 1 exists, so there is nothing to convert yet. Add a step
 * here for each later version. Every other key keeps its value.
 */
function migrateConfig(config: DesignKitConfig): DesignKitConfig {
  return { ...config, kitVersion: KIT_VERSION };
}

/**
 * Returns the file that someone changed during the update, or null. `path`
 * starts at the app, and `copy` is absolute.
 */
async function syncTemplates(
  files: ProjectFiles,
  config: DesignKitConfig,
  result: CommandResult,
  stderr: (text: string) => void,
): Promise<{ path: string; copy: string | null } | null> {
  for (const { path, content } of renderManagedTemplates(
    files.appDir,
    config,
  )) {
    const current = files.read(path);
    const hash = sha256(content);
    if (current === null) {
      if (isNewPrototypeShim(files, config, path)) {
        files.write(path, content);
        config.templateHashes = { ...config.templateHashes, [path]: hash };
      }
      continue;
    }

    const recorded = config.templateHashes?.[path];
    const isCurrent = hasHash(current, hash);
    if (!isCurrent && !(recorded !== undefined && hasHash(current, recorded))) {
      stderr(
        createTwoFilesPatch(
          path,
          path,
          current,
          content,
          "yours",
          `Design-Kit ${KIT_VERSION}`,
        ),
      );
      result.skipped.push({ path, reason: "modified" });
      result.diagnostics.push({
        id: "update.template-modified",
        severity: "warning",
        message: `The file has local edits, so update did not change it. The diff against the template of Design-Kit ${KIT_VERSION} is on stderr.`,
        file: path,
      });
      continue;
    }
    if (!isCurrent) {
      const conflict = await files.replace(path, current, content);
      if (conflict) return { path, copy: conflict.copy };
      warnAboutThemesAddon(files.appDir, content, result);
    }
    config.templateHashes = { ...config.templateHashes, [path]: hash };
  }
  return null;
}

/**
 * `init` before 0.4.0 wrote only the `design-system` shims. A missing
 * `design-prototype` shim is new when the `design-system` shim in the same
 * agent folder exists and design-kit.json has no hash for the missing file. A
 * recorded hash means that someone deleted the file, so update leaves it out.
 * A project set up with --no-skills has neither shim and gets none.
 */
function isNewPrototypeShim(
  files: ProjectFiles,
  config: DesignKitConfig,
  path: string,
): boolean {
  const shim = SKILL_SHIMS.find((entry) => entry.path === path);
  return (
    shim?.skill === "design-prototype" &&
    config.templateHashes?.[path] === undefined &&
    files.exists(shim.designSystemPath)
  );
}

/**
 * An app that gained a second color scheme, in design-kit.json or as a `.dark`
 * rule in the theme, needs a package that init left out.
 */
function warnAboutThemesAddon(
  appDir: string,
  content: string,
  result: CommandResult,
): void {
  const name = "@storybook/addon-themes";
  if (!content.includes(`from "${name}"`)) return;
  const { dependencies, devDependencies } = readManifest(appDir);
  if (dependencies?.[name] || devDependencies?.[name]) return;
  result.nextSteps.push(
    `Install ${name}@${STORYBOOK_VERSION} as a dev dependency. The app has a light and a dark color scheme now, and .storybook/preview.ts imports that package.`,
  );
}

async function syncComponents(
  files: ProjectFiles,
  config: DesignKitConfig,
  options: UpdateOptions,
  deps: UpdateDeps,
  result: CommandResult,
  stderr: (text: string) => void,
): Promise<void> {
  const { appDir } = files;
  const { ui, draft } = config.paths;
  const components = readComponentsConfig(appDir);
  if (!components.ok && components.reason === "missing") {
    result.nextSteps.push(
      "The app has no components.json, so update did not compare any component with shadcn.",
    );
    return;
  }
  const localUtils = components.ok
    ? findLocalUtils(appDir, components.config)
    : null;
  const imports = components.ok
    ? createComponentImports(appDir, config, components.config, localUtils)
    : null;
  const fetchUpstream =
    deps.fetchUpstream ??
    ((name, _appDir, spec) =>
      fetchWithShadcn(name, spec, appDir, config, deps.run ?? runCommand));

  for (const [name, { hash, source }] of Object.entries(
    config.upstreamComponents ?? {},
  )) {
    const path = [ui, draft]
      .map((folder) => posix.join(folder, `${name}.tsx`))
      .find((file) => files.exists(file));
    if (!path) {
      result.skipped.push({ path: name, reason: "missing" });
      continue;
    }
    if (source === null) {
      result.diagnostics.push({
        id: "update.component-without-source",
        severity: "info",
        message: `${name} came from a local file, so update cannot compare it.`,
        file: path,
      });
      continue;
    }
    const spec = source ?? name;
    const origin = source ?? "shadcn";

    let upstream: string;
    try {
      upstream = await fetchUpstream(name, appDir, spec);
    } catch (error) {
      failedResult(result, 3, {
        id: "update.component-check-failed",
        message: `${origin} did not return the source of ${name}. ${errorMessage(error)}`,
        file: path,
      });
      result.ok = false;
      result.exitCode = 3;
      continue;
    }

    // The recorded hash covers the bytes that shadcn wrote for `add`.
    if (sha256(upstream) === hash) continue;
    if (
      imports
        ?.upstreamForms(upstream)
        .some((original) => sha256(original) === hash)
    ) {
      continue;
    }

    const {
      text: next,
      unresolvedDeps,
      unsupportedUtilsImports,
    } = imports
      ? imports.forProjectChecked(upstream, dirname(path))
      : { text: upstream, unresolvedDeps: [], unsupportedUtilsImports: [] };
    if (unresolvedDeps.length > 0) {
      const missing = unresolvedDeps.join(", ");
      result.skipped.push({ path, reason: "unresolved-dependency" });
      if (options.applyComponents) {
        result.ok = false;
        result.exitCode = 1;
      }
      result.diagnostics.push({
        id: "update.component-unresolved-dependency",
        severity: options.applyComponents ? "error" : "warning",
        message: `${origin} updated ${name} to import unapproved component(s) (${missing}), so update did not write a draft import into ${path}. Promote ${missing} first.`,
        file: path,
      });
      continue;
    }
    if (localUtils && unsupportedUtilsImports.length > 0) {
      const { problem, fix } = describeMissingUtilsImports(
        unsupportedUtilsImports,
        toAppPath(appDir, localUtils.file),
      );
      result.skipped.push({ path, reason: "unsupported-utils-import" });
      if (options.applyComponents) {
        result.ok = false;
        result.exitCode = 1;
      }
      result.diagnostics.push({
        id: "update.unsupported-utils-import",
        severity: options.applyComponents ? "error" : "warning",
        message: `The upstream source of ${name} ${problem} So update did not change ${path}.`,
        file: path,
        fix: `${fix} Then run "${formatDesignKitCommand(appDir, "update --apply-components")}" again.`,
      });
      continue;
    }

    const local = files.read(path)!;
    if (hasHash(local, sha256(next))) {
      // Someone already ported the change, or only an import folder differs.
      recordUpstream(config, name, upstream);
      continue;
    }

    if (isUntouched(local, hash, dirname(path), imports)) {
      if (options.applyComponents) {
        files.write(path, next);
        recordUpstream(config, name, upstream);
      } else {
        result.nextSteps.push(
          `${path} has an upstream change and no local edits. Run "${formatDesignKitCommand(appDir, "update --apply-components")}" to apply it.`,
        );
      }
      continue;
    }

    // `shadcn add --diff` ignores --path, so it cannot compare a draft.
    stderr(
      createTwoFilesPatch(
        path,
        path,
        local,
        next,
        "yours",
        source ?? `shadcn ${SHADCN_VERSION}`,
      ),
    );
    result.skipped.push({ path, reason: "modified" });
    result.diagnostics.push({
      id: "update.component-upstream-changed",
      severity: "warning",
      message: `${origin} changed ${name}, and the local file has edits or an import that the update would point at another file. Port the upstream change by hand. The diff is on stderr.`,
      file: path,
    });
  }
}

/** `source` is the text that shadcn wrote, before any change to its imports. */
function recordUpstream(
  config: DesignKitConfig,
  name: string,
  source: string,
): void {
  const from = config.upstreamComponents?.[name]?.source;
  config.upstreamComponents = {
    ...config.upstreamComponents,
    // A version and a commit would be those of the old text.
    [name]: {
      hash: sha256(source),
      shadcnVersion: SHADCN_VERSION,
      ...(from !== undefined && { source: from }),
    },
  };
}

/**
 * Reports whether a component has no local edits. `add` and `promote` rewrite
 * imports after shadcn writes the file, so the function puts shadcn's import
 * paths back and compares the hash. The local imports must also be ones that
 * `add` and `promote` write, and lead to the files that an update imports. Any
 * other file counts as edited. An alias through which TypeScript or Vite finds no
 * file is no edit, because earlier versions of Design-Kit wrote it.
 */
function isUntouched(
  local: string,
  recorded: string,
  folder: string,
  imports: ComponentImports | null,
): boolean {
  // Git on Windows may check a file out with CRLF, which is not an edit.
  const text = local.replaceAll("\r\n", "\n");
  if (hasHash(local, recorded))
    return imports === null || imports.keepsTargets(text, folder);
  if (!imports) return false;
  return imports
    .shadcnForms(text, folder)
    .some(
      (original) =>
        sha256(original) === recorded &&
        imports.projectForms(original, folder).includes(text),
    );
}

interface ComponentImports {
  /**
   * The source with the import paths that shadcn writes. shadcn imports a
   * component from the draft folder, unless the approved folder already has it.
   * The list has the texts for each of the two folders.
   */
  shadcnForms(source: string, folder: string): string[];
  /**
   * The source with the import paths that `add` and `promote` write, for the
   * components and hooks that the project has now. The first text has the paths
   * that they write now. The second one also has an alias through which
   * TypeScript or Vite finds no file, but never one that leads to another file.
   */
  projectForms(source: string, folder: string): string[];
  /**
   * Reports whether each import still leads to the same file after `add` or
   * `update` rewrites the paths, in each place that `createImportResolver` checks.
   * An import that finds no file does not count.
   */
  keepsTargets(source: string, folder: string): boolean;
  /**
   * The text that `add` writes. It also reports any component dependency that
   * does not exist in `paths.ui` when updating an approved component.
   */
  forProjectChecked(
    source: string,
    folder: string,
  ): {
    text: string;
    unresolvedDeps: string[];
    /** Names imported from "cn" that the project's own helper lacks. */
    unsupportedUtilsImports: string[];
  };
  /** Every text that `add` may have recorded for this upstream source. */
  upstreamForms(source: string): string[];
}

/**
 * When components.json has `"rsc": false`, shadcn 4.24.1 removes "use client"
 * from some files and keeps it in others. The result depends on which other
 * files the same run writes, so both texts stand for the same source.
 */
function directiveForms(source: string, components: ComponentsConfig) {
  const { rsc } = parseJsonc(readFileSync(components.file, "utf8")) as {
    rsc?: unknown;
  };
  if (rsc === true) return [source];
  const body = source.replace(/^(["'])use client\1;?\n+/, "");
  return [body, `"use client"\n\n${body}`];
}

/**
 * Each `folder` argument is relative to the app and holds the source file. With
 * `localUtils`, `add` pointed "cn" at the project's own helper, so the project
 * form does that too, and the shadcn forms also list the text with "cn".
 */
function createComponentImports(
  appDir: string,
  config: DesignKitConfig,
  components: ComponentsConfig,
  localUtils: LocalUtils | null,
): ComponentImports {
  const paths = resolveProjectPaths(appDir, config);
  const { ui, draft, hooks } = paths;
  const imports = createWorkingImports(paths, components);
  const earlierImports = createWorkingImports(paths, components, {
    withBrokenAliases: true,
  });
  const draftAlias = readDraftAlias(components, config);

  const isInside = (path: string, folder: string): boolean =>
    path === folder || path.startsWith(folder + sep);

  /** Changes only import paths, and only those of components and hooks. */
  const rewrite = (
    source: string,
    from: string,
    change: (target: string, specifier: string) => string,
  ): string =>
    applyTextEdits(
      source,
      moduleSpecifiers(source, "component.tsx").flatMap(
        ({ text, start, end }) => {
          const target = imports.resolve(text, from);
          if (
            !target ||
            (!isInside(target, ui) &&
              !isInside(target, draft) &&
              !isInside(target, hooks))
          ) {
            return [];
          }
          return [{ start, end, text: change(target, text) }];
        },
      ),
    );
  const nameOf = (target: string) => basename(withoutScriptExtension(target));
  const relIn = (target: string, folder: string) =>
    relative(folder, withoutScriptExtension(target)).replaceAll("\\", "/");
  const subpathOf = (target: string) =>
    isInside(target, draft)
      ? relIn(target, draft)
      : isInside(target, ui)
        ? relIn(target, ui)
        : isInside(target, hooks)
          ? relIn(target, hooks)
          : nameOf(target);
  const isHook = (target: string) =>
    isInside(target, hooks) || nameOf(target).startsWith("use-");
  const approved = (from: ProjectImports, target: string) =>
    from.specifier(isHook(target) ? "hooks" : "ui", subpathOf(target), draft);

  const importForms = (source: string, folder: string): string[] => {
    const from = resolve(appDir, folder);
    const specifiers: ((target: string) => string)[] = [
      ...(draftAlias
        ? [(target: string) => `${draftAlias}/${subpathOf(target)}`]
        : []),
      (target) => approved(earlierImports, target),
      // shadcn writes a relative path for an entry without a "*".
      (target) => approved(imports, target),
    ];
    const forms = specifiers.flatMap((specifier) => [
      rewrite(source, from, specifier),
      // For an entry such as "#ui/*": "./src/ui/*", shadcn keeps the extension.
      rewrite(source, from, (target) => {
        const text = specifier(target);
        return text.startsWith("#")
          ? `${text}${isHook(target) ? ".ts" : ".tsx"}`
          : text;
      }),
    ]);
    return [...new Set(forms)];
  };
  const shadcnForms = (source: string, folder: string): string[] => {
    const forms = importForms(source, folder);
    if (!localUtils) return forms;
    const from = resolve(appDir, folder);
    const { specifier, file } = localUtils;
    // shadcn may also have written the alias itself, so that form stays.
    return forms.flatMap((form) => [
      form,
      ...[imports, earlierImports].map((written) =>
        replaceModuleSpecifier(form, written.link(specifier, file, from), "cn"),
      ),
    ]);
  };
  const forProjectChecked = (
    source: string,
    folder: string,
    written: WorkingImports = imports,
  ): {
    text: string;
    unresolvedDeps: string[];
    unsupportedUtilsImports: string[];
  } => {
    const to = resolve(appDir, folder);
    const isApprovedTarget = to === ui;
    const unresolved = new Set<string>();
    // shadcn wrote the file for the draft folder.
    const text = rewrite(source, draft, (target, specifier) => {
      const name = nameOf(target);
      const isNested = ![ui, draft, hooks].includes(dirname(target));
      if (isHook(target)) {
        const hookRel = subpathOf(target);
        if (findImportedFile(join(hooks, hookRel))) {
          return written.specifier("hooks", hookRel, to);
        }
        if (isApprovedTarget) unresolved.add(hookRel);
        return specifier;
      }
      const subRel = isInside(target, draft)
        ? relIn(target, draft)
        : isInside(target, ui)
          ? relIn(target, ui)
          : name;
      if (!isNested && findImportedFile(join(ui, name))) {
        return written.specifier("ui", name, to);
      }
      if (isNested && findImportedFile(join(ui, subRel))) {
        return written.specifier("ui", subRel, to);
      }
      if (isApprovedTarget) {
        unresolved.add(subRel);
        return specifier;
      }
      if (findImportedFile(join(draft, subRel))) {
        return relativeSpecifier(to, join(draft, subRel));
      }
      return specifier;
    });
    return {
      text: localUtils
        ? replaceModuleSpecifier(
            text,
            "cn",
            written.link(localUtils.specifier, localUtils.file, to),
          )
        : text,
      unresolvedDeps: [...unresolved].sort(),
      unsupportedUtilsImports: localUtils
        ? missingUtilsImports(text, "component.tsx", localUtils.exports)
        : [],
    };
  };
  const projectForms = (source: string, folder: string): string[] =>
    [imports, earlierImports].map(
      (written) => forProjectChecked(source, folder, written).text,
    );
  const keepsTargets = (source: string, folder: string): boolean => {
    const from = resolve(appDir, folder);
    const targetsOf = (source: string) =>
      moduleSpecifiers(source, "component.tsx").map(({ text }) => {
        const path = imports.resolve(text, from);
        return { text, file: path ? findImportedFile(path) : null };
      });
    const next = targetsOf(forProjectChecked(source, folder).text);
    return targetsOf(source).every(({ text, file }, index) => {
      if (file === null || text === next[index]?.text) return true;
      // `resolve` knows only the file of the dev server. A build or Storybook can
      // load another one for the old import. The new one leads to one file.
      return (
        file === next[index]?.file &&
        earlierImports.link(text, file, from) === text
      );
    });
  };
  return {
    shadcnForms,
    projectForms,
    keepsTargets,
    forProjectChecked,
    upstreamForms: (source) =>
      importForms(source, config.paths.draft).flatMap((text) =>
        directiveForms(text, components),
      ),
  };
}

/** Returns undefined when no alias in components.json covers the drafts. */
function readDraftAlias(
  { aliases, resolved }: ComponentsConfig,
  { paths }: DesignKitConfig,
): string | undefined {
  const draft = normalizePath(paths.draft);
  // An alias such as `~/ui` for src/ui also gives the alias of src.
  for (const key of ["components", "ui", "hooks", "utils"] as const) {
    let alias = aliases[key];
    let folder = resolved[key];
    while (alias && folder) {
      if (draft.startsWith(`${folder}/`)) {
        return `${alias}${draft.slice(folder.length)}`;
      }
      if (posix.basename(alias) !== posix.basename(folder)) break;
      alias = parentFolder(alias);
      folder = parentFolder(folder);
    }
  }
  return undefined;
}

function parentFolder(path: string): string {
  const parent = posix.dirname(path);
  return parent === "." ? "" : parent;
}

/**
 * Runs the shadcn command of `add` in a temporary copy of the project's config
 * and returns the file that shadcn wrote. The copy has no components, so the
 * same upstream source always gives the same bytes. `spec` can bring more files
 * than the one of `name`. Nothing can answer a question of shadcn, and a registry
 * that does not answer in time counts as one that failed.
 */
async function fetchWithShadcn(
  name: string,
  spec: string,
  appDir: string,
  config: DesignKitConfig,
  run: RunCommandFn,
): Promise<string> {
  const tempDir = realpathSync(
    mkdtempSync(join(tmpdir(), "design-kit-update-")),
  );
  try {
    const stagedApp = stageProject(appDir, config, tempDir);
    const { draft } = config.paths;
    const { command, args } = downloadCommand(
      appDir,
      detectPackageManager(appDir),
      `shadcn@${SHADCN_VERSION}`,
      [
        "add",
        spec,
        "--path",
        draft,
        "--yes",
        "--overwrite",
        "--cwd",
        stagedApp,
      ],
    );
    // `yarn dlx` needs the Yarn version of the project, so this starts in the
    // app. shadcn itself works only in the folder after --cwd.
    const output = await run(command, args, {
      cwd: appDir,
      timeout: FETCH_TIMEOUT_MS,
    });
    const file = join(stagedApp, draft, `${name}.tsx`);
    // shadcn can exit 0 without writing anything.
    if (output.exitCode !== 0 || !existsSync(file)) {
      throw new Error(
        combinedOutput(output) || `It did not write ${name}.tsx.`,
      );
    }
    return readFileSync(file, "utf8");
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** The first run also downloads shadcn. */
const FETCH_TIMEOUT_MS = 180_000;

/** Files in the app folder that shadcn reads to detect the project. */
const STAGED_FILE =
  /^(components\.json|[jt]sconfig.*\.json|(vite|next|astro|app|tailwind|react-router)\.config\.[cm]?[jt]s)$/;

/** Copies what shadcn reads to a folder in `tempDir`, and returns its path. */
function stageProject(
  appDir: string,
  config: DesignKitConfig,
  tempDir: string,
): string {
  // The theme may be outside the app, such as ../../packages/theme.css. The
  // copy keeps the full path of the app, so "../" stays inside the temporary
  // folder.
  const stagedApp = join(tempDir, relative(parse(appDir).root, appDir));
  const { draft, theme } = config.paths;
  mkdirSync(join(stagedApp, draft), { recursive: true });
  if (existsSync(join(appDir, "src"))) {
    mkdirSync(join(stagedApp, "src"), { recursive: true });
  }
  for (const file of [
    ...readdirSync(appDir).filter((entry) => STAGED_FILE.test(entry)),
    theme,
  ]) {
    if (!existsSync(join(appDir, file))) continue;
    mkdirSync(dirname(join(stagedApp, file)), { recursive: true });
    copyFileSync(join(appDir, file), join(stagedApp, file));
  }
  flattenTsconfig(appDir, stagedApp);

  // shadcn installs the packages that package.json does not name. With these
  // settings, npm resolves them and installs nothing. npm ignores peer
  // dependencies here, so it does not resolve the packages of the app.
  const manifest = readManifest(appDir);
  const { tailwindcss, ...packages } = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
  };
  const staged = {
    private: true,
    type: "module",
    packageManager: "npm@11.0.0",
    imports: manifest.imports,
    // shadcn reads the Tailwind version here.
    devDependencies: semver.validRange(tailwindcss) ? { tailwindcss } : {},
    peerDependencies: Object.fromEntries(
      Object.keys(packages).map((name) => [name, "*"]),
    ),
  };
  writeFileSync(join(stagedApp, "package.json"), JSON.stringify(staged));
  writeFileSync(
    join(stagedApp, ".npmrc"),
    "package-lock-only=true\nlegacy-peer-deps=true\nignore-scripts=true\n",
  );
  return stagedApp;
}

/** The copy lacks the files that tsconfig.json extends, so it gets the paths. */
function flattenTsconfig(appDir: string, stagedApp: string): void {
  const file = join(appDir, "tsconfig.json");
  if (!existsSync(file)) return;
  const { ts } = createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
  const { config } = readConfigFile(ts, file, ts.sys.readFile) as {
    config?: { extends?: unknown };
  };
  if (!config?.extends) return;
  const { options } = ts.parseJsonConfigFileContent(
    config,
    { ...ts.sys, readDirectory: () => [] },
    appDir,
    undefined,
    file,
  );
  if (!options.paths) return;
  const base =
    options.baseUrl ?? (options.pathsBasePath as string | undefined) ?? appDir;
  const baseUrl = relative(appDir, base).replaceAll("\\", "/");
  writeFileSync(
    join(stagedApp, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        ...(baseUrl || options.baseUrl ? { baseUrl: baseUrl || "." } : {}),
        paths: options.paths,
      },
    }),
  );
}
