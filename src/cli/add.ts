import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import {
  basename,
  dirname,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parse as parseJsonc } from "jsonc-parser";
import postcss from "postcss";
import type {
  AddOptions,
  CommandName,
  CommandResult,
  Diagnostic,
  ExitCode,
  SharedCliOptions,
} from "../core/cli-types";
import {
  COMPONENT_SOURCE,
  type DesignKitConfig,
  DesignKitConfigError,
  readDesignKitConfig,
  writeDesignKitConfig,
} from "../core/config";
import {
  type ComponentsConfig,
  createImportResolver,
  detectPackageManager,
  findMissingAliases,
  formatDesignKitCommand,
  isYarnClassic,
  type PackageManager,
  projectFolders,
  readComponentsConfig,
  type ResolvedProjectPaths,
  resolveProjectPaths,
  resolveTsconfigAlias,
} from "../core/paths";
import {
  applyTextEdits,
  createProjectImports,
  findComponentExport,
  findImportedFile,
  moduleSpecifiers,
  type ProjectImports,
  relativeSpecifier,
  renderFallbackStory,
  requiredProps,
  syntaxErrors,
  toPosixPath,
  withoutScriptExtension,
} from "../core/stories";
import {
  type CommandOutput,
  FileTransaction,
  type FileTransactionOptions,
  type RunCommand,
  runCommand,
  sha256,
} from "../core/transaction";
import { findStories, LOADED_STORY } from "../core/find-component";
import { hasStories } from "../core/bases";
import { SHADCN_VERSION } from "../core/upstream";
import { findPlugin } from "../plugins";
import {
  loadRegistryStory,
  missingStoryDeps,
  missingStoryPackages,
  type RegistryStory,
  transformRegistryStory,
} from "../plugins/shadcn/story-registry";
import { StoryMetaError } from "../vitest/story-meta";
import {
  describeMissingUtilsImports,
  findLocalUtils,
  type LocalUtils,
  missingUtilsImports,
  replaceModuleSpecifier,
} from "./doctor";
import {
  canLock,
  describeKeptFiles,
  describeOpenRecoveries,
  withFilesLock,
} from "./recover";

/** Replacements for the network and for child processes in tests. */
export interface AddDeps {
  runCommand?: RunCommand;
  fetch?: typeof fetch;
  /** Progress messages. Default: stderr. */
  log?: (message: string) => void;
  transaction?: FileTransactionOptions;
}

interface RequestedComponent {
  /** What the user typed, and what shadcn receives. */
  spec: string;
  /** File name without its extension. Null for a URL and a JSON file. */
  name: string | null;
  /** True for a name from shadcn's own registry. */
  plain: boolean;
}

/** What design-kit.json gets for a component. */
type RecordedSource =
  | { kind: "shadcn" }
  | { kind: "registry"; source: string }
  | { kind: "file" }
  /** The address can hold a token, so there is no record. */
  | { kind: "secret"; address: string };

function readSource({ spec, plain }: RequestedComponent): RecordedSource {
  if (plain) return { kind: "shadcn" };
  if (COMPONENT_SOURCE.test(spec)) return { kind: "registry", source: spec };
  if (!URL.canParse(spec)) return { kind: "file" };
  const { origin, pathname } = new URL(spec);
  return { kind: "secret", address: origin + pathname };
}

interface NewComponent {
  name: string;
  /** True when a shadcn name, not a URL or a namespaced item, installed it. */
  plain: boolean;
}

/** A name in shadcn's own registry. */
export const PLAIN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** File name of a component that the project already has. */
const LOCAL_NAME = /^[A-Za-z0-9_-]+$/;
const NAMESPACED_NAME = /^@[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)+$/i;
const HOOK_FILE = /^use-.*\.tsx?$/;
const STORY_SUFFIX = ".stories.tsx";
const STORY_FILE = /\.stories\.[cm]?[jt]sx?$/;
const SCRIPT_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const LOCKFILE_NAMES = [
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
];
/** An install may also change these. */
const INSTALL_FILE_NAMES = [
  "package.json",
  "pnpm-workspace.yaml",
  ".pnp.cjs",
  ".pnp.loader.mjs",
  ...LOCKFILE_NAMES,
];
const MANIFEST_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];
/** A lowercase npm name without a version. */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** The framework or `init` provides these, and the paths below them. */
const PROVIDED_PACKAGES = new Set(["cn", "next", "react", "react-dom", "vite"]);
/**
 * Packages that shadcn components import at run time. `add` installs only
 * these, because a registry item can name any package.
 */
const RUNTIME_PACKAGES = new Set([
  "@base-ui/react",
  "@hookform/resolvers",
  "@phosphor-icons/react",
  "@radix-ui/react-accordion",
  "@radix-ui/react-alert-dialog",
  "@radix-ui/react-aspect-ratio",
  "@radix-ui/react-avatar",
  "@radix-ui/react-checkbox",
  "@radix-ui/react-collapsible",
  "@radix-ui/react-context-menu",
  "@radix-ui/react-dialog",
  "@radix-ui/react-dropdown-menu",
  "@radix-ui/react-hover-card",
  "@radix-ui/react-icons",
  "@radix-ui/react-label",
  "@radix-ui/react-menubar",
  "@radix-ui/react-navigation-menu",
  "@radix-ui/react-popover",
  "@radix-ui/react-progress",
  "@radix-ui/react-radio-group",
  "@radix-ui/react-scroll-area",
  "@radix-ui/react-select",
  "@radix-ui/react-separator",
  "@radix-ui/react-slider",
  "@radix-ui/react-slot",
  "@radix-ui/react-switch",
  "@radix-ui/react-tabs",
  "@radix-ui/react-toast",
  "@radix-ui/react-toggle",
  "@radix-ui/react-toggle-group",
  "@radix-ui/react-tooltip",
  "@shadcn/react",
  "@tabler/icons-react",
  "@tanstack/react-table",
  "@ui-sdk/react",
  "class-variance-authority",
  "clsx",
  "cmdk",
  "date-fns",
  "embla-carousel-react",
  "input-otp",
  "lucide-react",
  "next-themes",
  "radix-ui",
  "react-aria-components",
  "react-day-picker",
  "react-hook-form",
  "react-resizable-panels",
  "recharts",
  "sonner",
  "tailwind-merge",
  "tw-animate-css",
  "vaul",
  "zod",
]);
const MAX_OUTPUT_LINES = 60;

/** Stops a command. The caller rolls back and reports the diagnostic. */
export class CommandFailure extends Error {
  readonly exitCode: ExitCode;
  readonly diagnostics: Diagnostic[];

  constructor(exitCode: ExitCode, ...diagnostics: Diagnostic[]) {
    super(diagnostics.map(({ message }) => message).join("\n"));
    this.exitCode = exitCode;
    this.diagnostics = diagnostics;
  }
}

/**
 * Runs `design-kit add`. It installs shadcn components as drafts, corrects what
 * `shadcn add --path` gets wrong, and writes a story for each new component. A
 * `ui` component that is in `storyCoverage.exclude` and has no story gets only a
 * fallback story. A component that the project already has may have a name that
 * shadcn does not accept, such as "Button". A failure restores every file.
 */
export async function runAdd(
  options: AddOptions,
  deps: AddDeps = {},
): Promise<CommandResult> {
  const result = createResult("add");
  return changeProject(options, result, (isHeld) =>
    add(options, deps, result, isHeld),
  );
}

async function add(
  options: AddOptions,
  deps: AddDeps,
  result: CommandResult,
  isHeld?: () => boolean,
): Promise<CommandResult> {
  const loaded = loadProject(options.cwd);
  const invalid = options.components.filter(
    (spec) =>
      !parseComponent(spec) &&
      // Without a valid config, nothing shows whether the file exists.
      ("diagnostic" in loaded
        ? !LOCAL_NAME.test(spec)
        : !isLocalComponent(loaded, spec)),
  );
  if (invalid.length > 0) {
    return refuse(
      result,
      2,
      ...invalid.map((spec) =>
        errorDiagnostic(
          "add.invalid-name",
          `"${spec}" is not a component name. Use a shadcn name such as "button", a namespaced name such as "@acme/button", a URL, a JSON file such as "./button.json", or the file name of a draft or of a ui component in storyCoverage.exclude.`,
        ),
      ),
    );
  }
  if ("diagnostic" in loaded) return refuse(result, 2, loaded.diagnostic);
  const { components, paths } = loaded;
  if (components === null) {
    return refuse(result, 2, {
      ...errorDiagnostic(
        "components.missing",
        "add installs components of shadcn, and shadcn needs components.json. The app has no such file. Nothing was changed.",
      ),
      file: "components.json",
      fix: "Write a component by hand in the draft folder, or set up shadcn and Tailwind CSS in this app first.",
    });
  }
  const project: ShadcnProject = { ...loaded, components };

  if (options.stories && findPlugin(project.config.framework) === null) {
    options = { ...options, stories: false };
    result.nextSteps.push(
      "Design-Kit has no plugin for the framework of this app, so add writes no story. Write a story beside each new component.",
    );
  }
  if (resolve(paths.appDir, project.components.theme) !== paths.theme) {
    return refuse(result, 2, {
      ...errorDiagnostic(
        "config.invalid",
        `paths.theme in design-kit.json is "${project.config.paths.theme}", but tailwind.css in components.json is "${project.components.theme}". shadcn adds theme tokens to the second file.`,
      ),
      file: "design-kit.json",
      fix: "Write the same path in both files.",
    });
  }
  const unsafeAlias = findUnsafeAlias(paths.appDir, project.components);
  if (unsafeAlias) {
    return refuse(result, 2, {
      ...errorDiagnostic(
        "config.invalid",
        `aliases.${unsafeAlias.key} in components.json resolves to "${unsafeAlias.folder}", which contains the app directory. Point every alias at a subfolder inside the app so Design-Kit can restore files on failure.`,
      ),
      file: "components.json",
      fix: `Move aliases.${unsafeAlias.key} to a subfolder under the app directory.`,
    });
  }
  const install: RequestedComponent[] = [];
  /** Existing component files that only need a story. */
  const withoutStory = new Set<string>();
  for (const spec of new Set(options.components)) {
    const component = parseComponent(spec) ?? {
      spec,
      name: spec,
      plain: false,
    };
    const { name } = component;
    const draftFile = name && join(paths.draft, `${name}.tsx`);
    const uiFile = name && join(paths.ui, `${name}.tsx`);
    if (uiFile && existsSync(uiFile)) {
      const reason = !isExcluded(project, uiFile)
        ? "approved"
        : findStories(uiFile).length > 0
          ? "story-exists"
          : options.stories
            ? null
            : "no-stories";
      if (reason === null) withoutStory.add(uiFile);
      else result.skipped.push({ path: displayPath(paths, uiFile), reason });
    } else if (draftFile && existsSync(draftFile)) {
      if (options.stories && findStories(draftFile).length === 0) {
        withoutStory.add(draftFile);
      } else {
        result.skipped.push({
          path: displayPath(paths, draftFile),
          reason: "draft-exists",
        });
      }
    } else if (!install.some((other) => name && other.name === name)) {
      install.push(component);
    }
  }
  if (install.length === 0 && withoutStory.size === 0) return result;

  // shadcn would stop at these aliases too, but its message names no entry. A
  // component that only needs a story does not need shadcn.
  const missingAliases =
    install.length === 0
      ? []
      : findMissingAliases(paths.appDir, project.components).filter(
          ({ stopsShadcn }) => stopsShadcn,
        );
  if (missingAliases.length > 0) {
    return refuse(
      result,
      2,
      ...missingAliases.map(({ message }) => ({
        ...errorDiagnostic("components.invalid", message),
        file: "components.json",
      })),
    );
  }

  if (options.dryRun) {
    planAdd(options, paths, install, withoutStory, result);
    return result;
  }

  const transaction = new FileTransaction({
    journal: { appDir: paths.appDir, command: "add" },
    isHeld,
    ...deps.transaction,
  });
  try {
    const run = new AddRun(options, deps, project, transaction, result);
    transaction.snapshot(...run.snapshotPaths());
    await run.execute(install, withoutStory);
    transaction.commit();
    result.diagnostics.push(
      ...describeKeptFiles(paths.appDir, result.command, transaction.kept),
    );
    return result;
  } catch (error) {
    return rollBack(result, transaction, paths, error, {
      exitCode: 3,
      id: "add.failed",
    });
  } finally {
    // Does nothing after a commit or a rollback.
    transaction.rollback();
  }
}

function planAdd(
  options: AddOptions,
  paths: ResolvedProjectPaths,
  install: readonly RequestedComponent[],
  withoutStory: Iterable<string>,
  result: CommandResult,
): void {
  for (const { name, spec } of install) {
    if (!name) {
      result.nextSteps.push(
        `Run the command without --dry-run to see which files ${spec} adds.`,
      );
      continue;
    }
    const file = join(paths.draft, `${name}.tsx`);
    result.created.push(displayPath(paths, file));
    if (options.stories && findStories(file).length === 0) {
      result.created.push(displayPath(paths, storyOf(file)));
    }
  }
  for (const file of withoutStory) {
    if (findComponentExport(file, readFileSync(file, "utf8"))) {
      result.created.push(displayPath(paths, storyOf(file)));
    } else {
      result.diagnostics.push(noComponentExport(paths, file));
    }
  }
  if (install.length > 0) {
    result.updated.push(displayPath(paths, paths.configFile));
    result.nextSteps.push(
      "shadcn may also add dependencies, hooks, packages, and theme tokens. A dry run does not download them.",
    );
  }
}

/** One run of `add` inside a transaction. */
class AddRun {
  readonly #options: AddOptions;
  readonly #paths: ResolvedProjectPaths;
  readonly #config: DesignKitConfig;
  readonly #components: ComponentsConfig;
  readonly #imports: WorkingImports;
  readonly #transaction: FileTransaction;
  readonly #result: CommandResult;
  readonly #packageManager: PackageManager;
  readonly #run: RunCommand;
  readonly #fetch: typeof fetch;
  readonly #log: (message: string) => void;
  /** Hashes of the files as shadcn wrote them, by component name. */
  readonly #hashes = new Map<string, string>();
  /** Where the components in `#hashes` came from. */
  readonly #sources = new Map<string, RecordedSource>();
  /** True after an item from another source than shadcn wrote a component. */
  #wroteOther = false;
  /** Of the last run for such an item. */
  #lastOutput: CommandOutput | null = null;
  /** Imports that already have an `add.unresolved-package` warning. */
  readonly #unresolved = new Set<string>();
  /**
   * The project's own cn helper. Read before shadcn runs, because shadcn may
   * write a utils file. Null when the project uses the cn package.
   */
  readonly #localUtils: LocalUtils | null;

  constructor(
    options: AddOptions,
    deps: AddDeps,
    project: ShadcnProject,
    transaction: FileTransaction,
    result: CommandResult,
  ) {
    this.#options = options;
    this.#paths = project.paths;
    this.#config = project.config;
    this.#components = project.components;
    this.#imports = createWorkingImports(project.paths, project.components);
    this.#transaction = transaction;
    this.#result = result;
    this.#packageManager = detectPackageManager(project.paths.appDir);
    const run = deps.runCommand ?? runCommand;
    this.#run = async (...args) => {
      const output = await run(...args);
      transaction.recordCommand();
      return output;
    };
    this.#fetch = deps.fetch ?? fetch;
    this.#log = deps.log ?? ((message) => console.error(message));
    this.#localUtils = findLocalUtils(project.paths.appDir, project.components);
  }

  readonly #designKit = (args: string): string =>
    formatDesignKitCommand(this.#paths.appDir, args, this.#packageManager);

  snapshotPaths(): string[] {
    const { draft, ui, hooks, theme, configFile, componentsFile, appDir } =
      this.#paths;
    return [
      draft,
      ui,
      hooks,
      theme,
      configFile,
      componentsFile,
      ...this.#utilsFiles(),
      ...this.#aliasFolders(),
      ...projectFolders(appDir).flatMap((folder) =>
        INSTALL_FILE_NAMES.map((name) => join(folder, name)),
      ),
    ];
  }

  async execute(
    install: readonly RequestedComponent[],
    withoutStory: Iterable<string>,
  ): Promise<void> {
    const added: NewComponent[] = [];
    const plain = install.filter((component) => component.plain);
    if (plain.length > 0) added.push(...(await this.#install(plain, true)));
    // Separate runs show which files came from which source.
    const others = install.filter((component) => !component.plain);
    for (const component of others) {
      added.push(...(await this.#install([component], false)));
      // An earlier item can already have brought it along.
      const { name } = component;
      if (name !== null && this.#hashes.has(name))
        this.#sources.set(name, readSource(component));
    }
    if (others.length > 0 && !this.#wroteOther) {
      throw shadcnFailure(others, this.#lastOutput);
    }

    if (this.#options.stories) {
      for (const file of withoutStory) this.#writeFallbackStory(file);
      await this.#addStories(added);
    }

    this.#recordHashes();
    const { created, updated } = this.#transaction.changes();
    this.#checkSyntax([...created, ...updated]);
    this.#report();
  }

  // Installation

  /** Runs `shadcn add` and applies the corrections from the specification. */
  async #install(
    components: readonly RequestedComponent[],
    plain: boolean,
  ): Promise<NewComponent[]> {
    const { appDir, draft, ui, hooks } = this.#paths;
    const preExistingStories = new Set(
      [draft, ui, hooks, ...this.#aliasFolders()]
        .flatMap(listFiles)
        .filter((file) => STORY_FILE.test(file)),
    );
    const protectedFiles = [
      ...new Set([
        ...[draft, ui, hooks].flatMap(listFiles),
        ...preExistingStories,
        ...this.#utilsFiles().filter((file) => existsSync(file)),
      ]),
    ].map((file) => [file, readFileSync(file)] as const);

    const [command, ...runnerArgs] = oneOffRunner(this.#packageManager, appDir);
    const args = [
      ...runnerArgs,
      `shadcn@${SHADCN_VERSION}`,
      "add",
      ...components.map(({ spec }) => spec),
      "--path",
      this.#config.paths.draft,
      "--yes",
      "--overwrite",
    ];
    this.#log(`Running ${command} ${args.join(" ")}`);
    const output = await this.#run(command!, args, { cwd: appDir });

    // shadcn also exits 0 when it wrote nothing, so check the disk too.
    const existing = new Set(protectedFiles.map(([file]) => file));
    let written = listFiles(draft).filter((file) => !existing.has(file));
    // Another item of the same command can have written the files of this one, so
    // `execute` checks those of other sources after the last run.
    const missing = components.filter(
      ({ name, plain: isPlain }) =>
        isPlain && !written.includes(join(draft, `${name}.tsx`)),
    );
    if (failed(output) || missing.length > 0) {
      throw shadcnFailure(missing.length > 0 ? missing : components, output);
    }
    if (!plain) {
      this.#lastOutput = output;
      this.#wroteOther ||= written.some((file) => file.endsWith(".tsx"));
    }

    const [first] = components;
    for (const file of written.filter((path) => this.#isComponent(path))) {
      const name = componentName(file);
      this.#hashes.set(name, sha256(readFileSync(file)));
      if (first) this.#sources.set(name, readSource(first));
    }
    for (const [file, bytes] of protectedFiles) {
      if (!existsSync(file) || !readFileSync(file).equals(bytes)) {
        this.#transaction.write(file, bytes);
      }
    }
    const utilsFiles = this.#utilsFiles();
    if (utilsFiles.some((file) => existing.has(file))) {
      // A new cn.ts would hide the project's own cn.js from imports.
      for (const file of utilsFiles) {
        if (!existing.has(file) && existsSync(file)) {
          this.#transaction.remove(file);
        }
      }
    }
    if (!this.#options.stories) {
      const incomingStories = new Set([
        ...written.filter((path) => STORY_FILE.test(path)),
        ...[ui, hooks, ...this.#aliasFolders()]
          .flatMap(listFiles)
          .filter(
            (path) => STORY_FILE.test(path) && !preExistingStories.has(path),
          ),
      ]);
      for (const file of incomingStories) {
        this.#transaction.remove(file);
      }
      written = written.filter((file) => !STORY_FILE.test(file));
    }

    // The story of an item has the name of its base, such as button-aria.stories.tsx.
    const storySuffix = new RegExp(
      `-${this.#components.base}(\\.stories\\.tsx?)$`,
    );
    const kept: { from: string; to: string }[] = [];
    for (const file of written) {
      const name = basename(file);
      const hook = HOOK_FILE.test(name);
      const to = hook ? join(hooks, name) : file.replace(storySuffix, "$1");
      // A component may have only one of `.stories.tsx` and `.stories.ts`.
      const otherStories = LOADED_STORY.test(to)
        ? [to, join(ui, basename(to))]
            .flatMap(findStories)
            .filter((story) => story !== to && story !== file)
        : [];
      if (
        existing.has(to) ||
        otherStories.length > 0 ||
        existsSync(join(ui, basename(to))) ||
        (hook && this.#hasHook(name))
      ) {
        this.#transaction.remove(file);
        this.#hashes.delete(componentName(file));
        continue;
      }
      if (to !== file) this.#transaction.move(file, to);
      kept.push({ from: file, to });
    }
    // Every file has its final place now, so the imports can be checked.
    for (const { from, to } of kept) this.#repairImports(from, to);
    // A file that does not parse seems to export no component.
    this.#checkSyntax(
      kept.map(({ to }) => to).filter((file) => this.#isComponent(file)),
    );

    // Some shadcn styles (for example radix-nova or new-york when components.json
    // already existed) emit imports such as class-variance-authority or radix-ui
    // without installing those packages into package.json.
    await this.#installComponentPackages(kept.map(({ to }) => to));

    return kept
      .filter(({ to }) => this.#isComponent(to))
      .map(({ to }) => ({ name: componentName(to), plain }));
  }

  /**
   * Installs known shadcn packages that the files import and that no
   * package.json lists. Any other missing package gets a warning.
   */
  async #installComponentPackages(files: readonly string[]): Promise<void> {
    const { appDir } = this.#paths;
    const missing = new Set<string>();
    let available: Set<string> | undefined;
    for (const file of files) {
      if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
      const content = readFileSync(file, "utf8");
      const folder = dirname(file);
      for (const { text } of moduleSpecifiers(content, file)) {
        if (
          /^([.#~/]|@\/)/.test(text) ||
          // A URL, or a virtual module such as "cloudflare:workers".
          /^[a-z][a-z\d+.-]*:/i.test(text) ||
          isBuiltin(text) ||
          this.#imports.resolve(text, folder) !== null
        ) {
          continue;
        }
        const name = barePackageName(text);
        available ??= availablePackages(appDir);
        if (name && available.has(name)) continue;
        if (name && isRuntimePackage(name)) missing.add(name);
        else this.#warnUnresolved(name, text, file);
      }
    }
    const packages = [...missing].sort();
    if (packages.length === 0) return;

    const [command, ...installArgs] = runtimeInstallCommand(
      this.#packageManager,
      appDir,
    );
    const args = [...installArgs, ...packages];
    this.#log(`Running ${command} ${args.join(" ")}`);
    const output = await this.#run(command!, args, { cwd: appDir });
    if (failed(output)) {
      throw new CommandFailure(
        3,
        errorDiagnostic(
          "add.install-failed",
          `${command} did not install ${packages.join(", ")}, which the added components import.\n${describeOutput(output)}`,
        ),
      );
    }
  }

  #warnUnresolved(name: string | null, specifier: string, file: string): void {
    const key = name ?? specifier;
    if (this.#unresolved.has(key)) return;
    this.#unresolved.add(key);
    this.#result.diagnostics.push({
      id: "add.unresolved-package",
      severity: "warning",
      message: name
        ? `${basename(file)} imports ${name}, which no package.json lists. The command did not install it, because it is not a package that shadcn components are known to use.`
        : `${basename(file)} imports "${specifier}", which is not a valid package name.`,
      file: displayPath(this.#paths, file),
      fix: name
        ? `Check that you trust ${name}, then run "${[...runtimeInstallCommand(this.#packageManager, this.#paths.appDir), name].join(" ")}".`
        : "Correct the import.",
    });
  }

  /**
   * Points imports of base components and hooks at the folder they are in. In
   * a project with its own cn helper, it also points "cn" at that helper. The
   * upstream hash already holds the bytes that shadcn wrote.
   */
  #repairImports(from: string, to: string): void {
    if (!/\.[cm]?[jt]sx?$/.test(to)) return;
    const { ui, draft, hooks } = this.#paths;
    const content = readFileSync(to, "utf8");
    const folder = dirname(to);
    const localUtils = this.#localUtils;
    this.#checkUtilsImports(content, to);
    const edits = moduleSpecifiers(content, to).flatMap(
      ({ text, start, end }) => {
        if (localUtils && text === "cn") {
          return [{ start, end, text: this.#cnSpecifier(localUtils, folder) }];
        }
        const target = this.#imports.resolve(text, dirname(from));
        if (!target) return [];
        let next = text;
        const file = findImportedFile(target);
        if (file && text.startsWith(".")) {
          if (from !== to) next = relativeSpecifier(folder, target);
        } else if (
          [ui, draft, hooks].includes(dirname(target)) &&
          !(file && this.#imports.link(text, file, folder) === text)
        ) {
          const name = basename(withoutScriptExtension(target));
          const home = file
            ? dirname(target)
            : [ui, hooks, draft].find((path) =>
                findImportedFile(join(path, name)),
              );
          if (home === ui) {
            next = this.#imports.specifier("ui", name, folder);
          } else if (home === hooks) {
            next = this.#imports.specifier("hooks", name, folder);
          } else if (home === draft) {
            next = relativeSpecifier(folder, join(draft, name));
          }
        }
        return next === text ? [] : [{ start, end, text: next }];
      },
    );
    if (edits.length > 0) {
      this.#transaction.write(to, applyTextEdits(content, edits));
    }
  }

  /**
   * Throws when a file imports a name from "cn" that the project's own helper
   * does not export, because pointing "cn" at the helper would break the file.
   */
  #checkUtilsImports(content: string, file: string): void {
    const localUtils = this.#localUtils;
    if (!localUtils) return;
    const missing = missingUtilsImports(content, file, localUtils.exports);
    if (missing.length === 0) return;
    const { appDir } = this.#paths;
    const { problem, fix } = describeMissingUtilsImports(
      missing,
      displayPath(this.#paths, localUtils.file),
    );
    const install = [
      ...runtimeInstallCommand(this.#packageManager, appDir),
      "cn",
    ].join(" ");
    throw new CommandFailure(3, {
      ...errorDiagnostic(
        "add.unsupported-utils-import",
        `${displayPath(this.#paths, file)} ${problem} So add cannot point "cn" at "${localUtils.specifier}", and it rolled back its changes.`,
      ),
      file: displayPath(this.#paths, file),
      fix: `${fix.slice(0, -1)} with "${install}". Then run add again.`,
    });
  }

  /** Points "cn" at the project's own helper after checking the names. */
  #pointCnAtHelper(content: string, file: string): string {
    const localUtils = this.#localUtils;
    if (!localUtils) return content;
    this.#checkUtilsImports(content, file);
    return replaceModuleSpecifier(
      content,
      "cn",
      this.#cnSpecifier(localUtils, dirname(file)),
    );
  }

  #cnSpecifier({ specifier, file }: LocalUtils, fromFolder: string): string {
    return this.#imports.link(specifier, file, fromFolder);
  }

  #hasHook(fileName: string): boolean {
    return (
      findImportedFile(
        join(this.#paths.hooks, withoutScriptExtension(fileName)),
      ) !== null
    );
  }

  /** The `cn` helper, which a registry item may replace. */
  #utilsFiles(): string[] {
    const { utils } = this.#components.resolved;
    if (!utils) return [];
    const base = withoutScriptExtension(join(this.#paths.appDir, utils));
    return SCRIPT_EXTENSIONS.map((extension) => base + extension);
  }

  /** Folders that shadcn finds through the aliases in components.json. */
  #aliasFolders(): string[] {
    const { appDir } = this.#paths;
    const { aliases, resolved } = this.#components;
    return [
      resolved.ui,
      resolved.components,
      resolved.hooks,
      aliases.lib ? resolveTsconfigAlias(appDir, aliases.lib) : null,
    ].flatMap((path) => {
      if (path === null) return [];
      const folder = resolve(appDir, path);
      // A snapshot of the whole app would include its build output.
      return `${appDir}${sep}`.startsWith(`${folder}${sep}`) ? [] : [folder];
    });
  }

  #isComponent(file: string): boolean {
    return (
      dirname(file) === this.#paths.draft && isComponentFile(basename(file))
    );
  }

  // Stories

  async #addStories(added: readonly NewComponent[]): Promise<void> {
    const registryStories = new Map<string, RegistryStory>();
    const fallbacks = new Set<string>();
    let round = [...added];
    while (round.length > 0) {
      const missing = new Set<string>();
      await Promise.all(
        round.map(async (component) => {
          const { name } = component;
          const [included] = findStories(storyFile(this.#paths, name));
          if (included) {
            this.#keepIncludedStory(name, included);
            return;
          }
          const story = await this.#downloadStory(component);
          if (story) registryStories.set(name, story);
          else fallbacks.add(name);
        }),
      );
      const available = this.#availableComponents();
      for (const [name, story] of registryStories) {
        const needs = missingStoryDeps(story.content, available);
        if (needs.length === 0) continue;
        if (this.#options.withStoryDeps) {
          for (const need of needs) missing.add(need);
          continue;
        }
        registryStories.delete(name);
        fallbacks.add(name);
        this.#result.diagnostics.push({
          id: "add.missing-story-deps",
          severity: "warning",
          message: `The registry story of ${name} imports components that this project lacks: ${needs.join(", ")}. ${name} got the fallback story.`,
          file: displayPath(this.#paths, storyFile(this.#paths, name)),
          fix: `To use the registry story, delete ${name}.tsx and ${name}${STORY_SUFFIX}, then run "${this.#designKit(`add ${name} --with-story-deps`)}".`,
        });
      }
      round =
        missing.size === 0
          ? []
          : await this.#install(
              [...missing]
                .sort()
                .map((name) => ({ spec: name, name, plain: true })),
              true,
            );
    }

    await this.#installStoryPackages([...registryStories.values()]);
    for (const [name, story] of registryStories) {
      this.#writeRegistryStory(name, story);
    }
    for (const name of fallbacks) {
      this.#writeFallbackStory(join(this.#paths.draft, `${name}.tsx`));
    }
  }

  async #downloadStory({
    name,
    plain,
  }: NewComponent): Promise<RegistryStory | null> {
    const { base } = this.#components;
    if (!plain || !hasStories(base)) return null;
    const download = await loadRegistryStory(name, this.#fetch, base);
    if (download.status === "found") return download.story;
    if (download.status === "failed") {
      this.#result.diagnostics.push({
        id: "add.story-download-failed",
        severity: "warning",
        message: `The registry story of ${name} did not download, so ${name} got the fallback story. ${download.reason}`,
        file: displayPath(this.#paths, storyFile(this.#paths, name)),
      });
    }
    return null;
  }

  async #installStoryPackages(
    stories: readonly RegistryStory[],
  ): Promise<void> {
    const { appDir, packageFile } = this.#paths;
    const manifest: unknown = existsSync(packageFile)
      ? parseJsonc(readFileSync(packageFile, "utf8"))
      : {};
    const packages = [
      ...new Set(
        stories.flatMap((story) => missingStoryPackages(story, manifest)),
      ),
    ].sort();
    if (packages.length === 0) return;

    const [command, ...installArgs] = devInstallCommand(
      this.#packageManager,
      appDir,
    );
    const args = [...installArgs, ...packages];
    this.#log(`Running ${command} ${args.join(" ")}`);
    const output = await this.#run(command!, args, { cwd: appDir });
    if (failed(output)) {
      throw new CommandFailure(
        3,
        errorDiagnostic(
          "add.install-failed",
          `${command} did not install ${packages.join(", ")}, which the stories import.\n${describeOutput(output)}`,
        ),
      );
    }
  }

  #writeRegistryStory(name: string, story: RegistryStory): void {
    const file = storyFile(this.#paths, name);
    try {
      this.#transaction.write(
        file,
        this.#pointCnAtHelper(
          transformRegistryStory(story.content, {
            sourceUrl: story.sourceUrl,
            resolveComponent: this.#componentSpecifier,
          }),
          file,
        ),
      );
    } catch (error) {
      if (!(error instanceof StoryMetaError)) throw error;
      this.#replaceUnreadableStory(name, error);
    }
  }

  /**
   * A registry item may bring its own story. It still needs the status tag. A
   * story from before this run stays as it is.
   */
  #keepIncludedStory(name: string, file: string): void {
    if (this.#transaction.original(file) !== null) return;
    try {
      this.#transaction.write(
        file,
        transformRegistryStory(readFileSync(file, "utf8"), {
          resolveComponent: this.#componentSpecifier,
        }),
      );
    } catch (error) {
      if (!(error instanceof StoryMetaError)) throw error;
      this.#replaceUnreadableStory(name, error);
    }
  }

  #replaceUnreadableStory(name: string, error: StoryMetaError): void {
    const component = join(this.#paths.draft, `${name}.tsx`);
    // The downloaded story may be a `.stories.ts` file.
    for (const story of findStories(component)) this.#transaction.remove(story);
    const replaced = this.#writeFallbackStory(component);
    this.#result.diagnostics.push({
      id: "add.story-unreadable",
      severity: "warning",
      message: `The downloaded story of ${name} cannot get the proposed tag, so ${replaced ? `${name} got the fallback story` : "the command did not keep it"}. ${error.message}`,
      file: displayPath(this.#paths, replaced ? storyOf(component) : component),
    });
  }

  /**
   * Writes the fallback story beside a component file. Returns false and warns
   * when the file exports no component. Also warns about required props, because
   * the fallback story passes none.
   */
  #writeFallbackStory(file: string): boolean {
    const content = readFileSync(file, "utf8");
    const story = renderFallbackStory(file, content);
    if (story === null) {
      this.#result.diagnostics.push(noComponentExport(this.#paths, file));
      return false;
    }
    this.#transaction.write(storyOf(file), story);
    const { names, isOptionalParameter } = requiredProps(
      file,
      content,
      this.#paths.appDir,
    );
    if (names.length > 0) {
      const name = componentName(file);
      const props = names.join(", ");
      this.#result.diagnostics.push({
        id: "add.fallback-required-props",
        severity: "warning",
        message: `The fallback story of ${name} passes no props, but the component requires ${props}. ${
          isOptionalParameter
            ? "The component also lets a caller leave out the props parameter, and Storybook rejects that type."
            : "The story fails the type check until it passes them."
        }`,
        file: displayPath(this.#paths, storyOf(file)),
        fix: `${
          isOptionalParameter
            ? "Make the props parameter of the component required, or make each prop optional. For required props, add"
            : "Add"
        } args with ${props} to the story before you run tsc or "${this.#designKit(`promote ${name}`)}".`,
      });
    }
    return true;
  }

  readonly #componentSpecifier = (name: string): string =>
    existsSync(join(this.#paths.ui, `${name}.tsx`))
      ? this.#imports.specifier("ui", name, this.#paths.draft)
      : `./${name}`;

  #availableComponents(): string[] {
    const { ui, draft } = this.#paths;
    return [ui, draft].flatMap((folder) =>
      existsSync(folder)
        ? readdirSync(folder).filter(isComponentFile).map(componentName)
        : [],
    );
  }

  // Results

  #recordHashes(): void {
    if (this.#hashes.size === 0) return;
    const upstreamComponents = { ...this.#config.upstreamComponents };
    const withoutRecord = new Map<string, string[]>();
    for (const [name, hash] of this.#hashes) {
      const from = this.#sources.get(name) ?? { kind: "shadcn" };
      const record = { hash, shadcnVersion: SHADCN_VERSION };
      switch (from.kind) {
        case "shadcn":
          upstreamComponents[name] = record;
          break;
        case "registry":
          upstreamComponents[name] = { ...record, source: from.source };
          break;
        case "file":
          upstreamComponents[name] = { ...record, source: null };
          break;
        case "secret":
          // An older record would name another source.
          delete upstreamComponents[name];
          withoutRecord.set(from.address, [
            ...(withoutRecord.get(from.address) ?? []),
            name,
          ]);
      }
    }
    for (const [address, names] of withoutRecord) {
      this.#result.diagnostics.push({
        id: "add.source-not-recorded",
        severity: "info",
        message: `The address ${address} came with a user, a query or a fragment, which can hold a token. So design-kit.json does not say where ${names.join(", ")} came from, and update cannot compare it.`,
        file: "design-kit.json",
      });
    }
    writeDesignKitConfig(this.#paths.appDir, {
      ...this.#config,
      upstreamComponents,
    });
  }

  #checkSyntax(files: readonly string[]): void {
    const diagnostics = files
      .filter((file) => /\.[cm]?tsx?$/.test(file))
      .flatMap((file) => {
        const [problem] = syntaxErrors(readFileSync(file, "utf8"), file);
        return problem
          ? [
              {
                ...errorDiagnostic(
                  "add.syntax-error",
                  `${basename(file)} has a syntax error on ${problem}`,
                ),
                file: displayPath(this.#paths, file),
              },
            ]
          : [];
      });
    if (diagnostics.length > 0) throw new CommandFailure(3, ...diagnostics);
  }

  #report(): void {
    const { theme, draft, ui } = this.#paths;
    const result = this.#result;
    const changes = this.#transaction.changes();
    const display = (file: string) => displayPath(this.#paths, file);
    result.created = changes.created.map(display);
    result.updated = changes.updated.map(display);
    result.deleted = changes.deleted.map(display);

    const tokens = new Set(
      themeTokens(this.#transaction.original(theme)?.toString("utf8") ?? ""),
    );
    result.themeTokensAdded = themeTokens(
      existsSync(theme) ? readFileSync(theme, "utf8") : "",
    ).filter((token) => !tokens.has(token));

    if (result.themeTokensAdded.length > 0) {
      result.nextSteps.push(
        `Review the tokens that shadcn added to ${display(theme)}.`,
      );
    }
    const storiesIn = (folder: string) =>
      changes.created
        .filter((file) => dirname(file) === folder && LOADED_STORY.test(file))
        .map((file) => basename(file).replace(LOADED_STORY, ""));
    const names = storiesIn(draft);
    if (names.length > 0) {
      result.nextSteps.push(
        `Review the drafts in Storybook. After a person approves them, run "${this.#designKit(`promote ${names.join(" ")}`)}".`,
      );
    }
    for (const name of storiesIn(ui)) {
      const file = join(ui, `${name}.tsx`);
      if (!isExcluded({ config: this.#config, paths: this.#paths }, file)) {
        continue;
      }
      result.nextSteps.push(
        `${display(file)} is in storyCoverage.exclude, so it got a fallback story with the "proposed" tag. The component file did not change. Replace the fallback story with stories that show the real states. After a person approves them, run "${this.#designKit(`promote ${name}`)}".`,
      );
    }
  }
}

function shadcnFailure(
  components: readonly RequestedComponent[],
  output: CommandOutput | null,
): CommandFailure {
  const names = components.map(({ spec }) => spec).join(", ");
  return new CommandFailure(
    3,
    errorDiagnostic(
      "add.shadcn-failed",
      `shadcn did not add ${names}.${output ? `\n${describeOutput(output)}` : ""}`,
    ),
  );
}

/** Custom properties that a stylesheet declares, in source order. */
function themeTokens(css: string): string[] {
  const tokens = new Set<string>();
  postcss.parse(css).walkDecls(/^--/, ({ prop }) => {
    tokens.add(prop);
  });
  return [...tokens];
}

function parseComponent(spec: string): RequestedComponent | null {
  if (PLAIN_NAME.test(spec)) return { spec, name: spec, plain: true };
  if (NAMESPACED_NAME.test(spec)) {
    return { spec, name: basename(spec), plain: false };
  }
  if (/^https?:\/\/\S+$/.test(spec) && URL.canParse(spec)) {
    return { spec, name: null, plain: false };
  }
  // shadcn reads such a path from the folder of the app.
  if (/^[^-].*\.json$/.test(spec) && !URL.canParse(spec)) {
    return { spec, name: null, plain: false };
  }
  return null;
}

/**
 * Reports whether `add` can write a story for a file that the project already
 * has: a draft, or a `ui` component in `storyCoverage.exclude`. It compares
 * names from the folder, because some file systems ignore case.
 */
function isLocalComponent(project: Project, name: string): boolean {
  if (!LOCAL_NAME.test(name)) return false;
  const { ui, draft } = project.paths;
  const file = `${name}.tsx`;
  const hasFile = (folder: string) =>
    existsSync(folder) && readdirSync(folder).includes(file);
  return hasFile(draft) || (hasFile(ui) && isExcluded(project, join(ui, file)));
}

function noComponentExport(
  paths: ResolvedProjectPaths,
  file: string,
): Diagnostic {
  const name = componentName(file);
  return {
    id: "add.no-component-export",
    severity: "warning",
    message: `${basename(file)} exports no component that a story can import, so it got no story.`,
    file: displayPath(paths, file),
    fix: `Export the component from the file, then run "${formatDesignKitCommand(paths.appDir, `add ${name}`)}". If the file holds no component, move it out of the folder.`,
  };
}

// Package managers

/** Command that runs a package once without installing it. */
function oneOffRunner(manager: PackageManager, appDir: string): string[] {
  switch (manager) {
    case "pnpm":
      return ["pnpm", "dlx"];
    case "yarn":
      // Yarn 1 has no dlx command.
      return isYarnClassic(appDir) ? ["npx", "--yes"] : ["yarn", "dlx"];
    case "bun":
      return ["bunx"];
    case "npm":
      return ["npx", "--yes"];
  }
}

/** Package that an import path belongs to. Null when no package can have it. */
function barePackageName(specifier: string): string | null {
  const name = specifier
    .split("?", 1)[0]!
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
  return PACKAGE_NAME.test(name) && name.length <= 214 ? name : null;
}

function isRuntimePackage(name: string): boolean {
  return RUNTIME_PACKAGES.has(name);
}

function findUnsafeAlias(
  appDir: string,
  components: ComponentsConfig,
): { key: string; folder: string } | null {
  const entries: [string, string | null][] = [
    ["ui", components.resolved.ui],
    ["components", components.resolved.components],
    ["hooks", components.resolved.hooks],
    [
      "lib",
      components.aliases.lib
        ? resolveTsconfigAlias(appDir, components.aliases.lib)
        : null,
    ],
    ["utils", components.resolved.utils],
  ];
  for (const [key, path] of entries) {
    if (path === null) continue;
    const folder = resolve(appDir, path);
    const rel = relative(appDir, folder);
    if (
      `${appDir}${sep}`.startsWith(`${folder}${sep}`) ||
      rel === "" ||
      rel.startsWith("..") ||
      rel.startsWith(`..${sep}`) ||
      (key === "utils" && dirname(folder) === appDir)
    ) {
      return { key, folder };
    }
  }
  return null;
}

/**
 * Packages that the app can import: those that a package.json in the project
 * folders lists, and the packages of the workspaces there.
 */
function availablePackages(appDir: string): Set<string> {
  const names = new Set(PROVIDED_PACKAGES);
  for (const folder of projectFolders(appDir)) {
    const manifest = readManifest(join(folder, "package.json"));
    for (const field of MANIFEST_FIELDS) {
      for (const name of Object.keys(manifest[field] ?? {})) names.add(name);
    }
    if (typeof manifest.name === "string") names.add(manifest.name);
    for (const pattern of workspacePatterns(folder, manifest.workspaces)) {
      for (const file of globSync(posix.join(pattern, "package.json"), {
        cwd: folder,
        exclude: (path) => basename(path) === "node_modules",
      })) {
        const { name } = readManifest(join(folder, file));
        if (typeof name === "string") names.add(name);
      }
    }
  }
  return names;
}

function readManifest(file: string): Record<string, unknown> {
  const value: unknown = existsSync(file)
    ? parseJsonc(readFileSync(file, "utf8"))
    : null;
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** Globs of workspace folders, from package.json and pnpm-workspace.yaml. */
function workspacePatterns(folder: string, workspaces: unknown): string[] {
  const listed = Array.isArray(workspaces)
    ? workspaces
    : (workspaces as { packages?: unknown } | null | undefined)?.packages;
  const patterns = Array.isArray(listed)
    ? listed.filter((entry): entry is string => typeof entry === "string")
    : [];
  const file = join(folder, "pnpm-workspace.yaml");
  if (existsSync(file)) {
    patterns.push(...yamlPackages(readFileSync(file, "utf8")));
  }
  return patterns.filter((pattern) => !pattern.startsWith("!"));
}

/** Reads the top-level `packages` list, in block or `[a, b]` form. */
function yamlPackages(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start === -1) return [];
  const [first, ...rest] = lines.slice(start);
  // The list ends at the next top-level key.
  const end = rest.findIndex((line) => /^[^\s#\-\]]/.test(line));
  const value = [
    first!.replace(/^packages\s*:/, ""),
    ...rest.slice(0, end === -1 ? undefined : end),
  ]
    .map((line) => line.replace(/(^|\s)#.*$/, ""))
    .join("\n");
  return [...value.matchAll(/"([^"]*)"|'([^']*)'|([^\s,[\]"']+)/g)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((entry) => entry !== "-");
}

function runtimeInstallCommand(
  manager: PackageManager,
  appDir: string,
): string[] {
  switch (manager) {
    case "pnpm":
      return existsSync(join(appDir, "pnpm-workspace.yaml"))
        ? ["pnpm", "add", "--workspace-root"]
        : ["pnpm", "add"];
    case "yarn":
      return ["yarn", "add"];
    case "bun":
      return ["bun", "add"];
    case "npm":
      return ["npm", "install"];
  }
}

function devInstallCommand(manager: PackageManager, appDir: string): string[] {
  switch (manager) {
    case "pnpm":
      // pnpm refuses to add a package to a workspace root without this flag.
      return existsSync(join(appDir, "pnpm-workspace.yaml"))
        ? ["pnpm", "add", "--save-dev", "--save-exact", "--workspace-root"]
        : ["pnpm", "add", "--save-dev", "--save-exact"];
    case "yarn":
      return ["yarn", "add", "--dev", "--exact"];
    case "bun":
      return ["bun", "add", "--dev", "--exact"];
    case "npm":
      return ["npm", "install", "--save-dev", "--save-exact"];
  }
}

// Files

function listFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

function isComponentFile(name: string): boolean {
  return name.endsWith(".tsx") && !/\.(stories|test|spec)\.tsx$/.test(name);
}

function componentName(file: string): string {
  return basename(file, ".tsx");
}

function storyFile(paths: ResolvedProjectPaths, name: string): string {
  return join(paths.draft, `${name}${STORY_SUFFIX}`);
}

/** Path of the story beside a component file. */
function storyOf(file: string): string {
  return file.replace(/\.tsx$/, STORY_SUFFIX);
}

// Shared with promote.ts

export interface Project {
  config: DesignKitConfig;
  paths: ResolvedProjectPaths;
  /** Null for an app without components.json, which uses no shadcn. */
  components: ComponentsConfig | null;
}

/** An app that `add` can install components of shadcn in. */
interface ShadcnProject extends Project {
  components: ComponentsConfig;
}

/**
 * Reads design-kit.json and components.json, or explains what is wrong. The app
 * can be without components.json, but not with an invalid one.
 */
export function loadProject(
  appDir: string,
): Project | { diagnostic: Diagnostic } {
  let config: DesignKitConfig;
  try {
    config = readDesignKitConfig(appDir);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return {
      diagnostic: {
        ...errorDiagnostic("config.invalid", error.message),
        file: "design-kit.json",
      },
    };
  }
  const components = readComponentsConfig(appDir);
  if (!components.ok && components.reason !== "missing") {
    return {
      diagnostic: {
        ...errorDiagnostic("components.invalid", components.message),
        file: "components.json",
      },
    };
  }
  return {
    config,
    paths: resolveProjectPaths(appDir, config),
    components: components.ok ? components.config : null,
  };
}

export interface WorkingImports extends ProjectImports {
  /**
   * `file` is the absolute path of the file that the import has to lead to. By
   * default that is the file that `name` has in the folder now.
   */
  specifier(
    folder: "ui" | "hooks",
    name: string,
    fromFolder: string,
    file?: string,
  ): string;
  /** Returns the import, or a relative path when it does not lead to `file`. */
  link(specifier: string, file: string, fromFolder: string): string;
}

export interface WorkingImportsOptions {
  /** Files that the command is about to move, from the old path to the new one. */
  moves?: ReadonlyMap<string, string>;
  /**
   * Also use an alias through which TypeScript or Vite finds no file, as earlier
   * versions of Design-Kit did. An alias that leads one of them to another file
   * never counts.
   */
  withBrokenAliases?: boolean;
}

/**
 * The imports that every command writes. `specifier` uses an alias of
 * components.json only when that exact import leads to the file in TypeScript, and
 * in the dev server and a build of the app and of its Storybook, or when the
 * alias may come from the Vite config. Otherwise it gives a relative path. Unlike
 * `createProjectImports`, `resolve` also reads `imports` in package.json.
 */
export function createWorkingImports(
  paths: ResolvedProjectPaths,
  components: Pick<ComponentsConfig, "aliases" | "resolved"> | null,
  { moves, withBrokenAliases = false }: WorkingImportsOptions = {},
): WorkingImports {
  const imports = createProjectImports(paths, components);
  const resolver = createImportResolver(paths.appDir, moves);
  const leadsTo = (specifier: string, file: string, fromFolder: string) => {
    switch (resolver.match(specifier, file, fromFolder)) {
      case "same":
      case "unknown":
        return true;
      case "none":
        return withBrokenAliases;
      case "other":
        return false;
    }
  };
  return {
    resolve(specifier, fromFolder) {
      const path = /^\.{1,2}(\/|$)/.test(specifier)
        ? undefined
        : resolver.resolve(specifier);
      return path === undefined ? imports.resolve(specifier, fromFolder) : path;
    },
    specifier(folder, name, fromFolder, file) {
      const written = imports.specifier(folder, name, fromFolder);
      if (written.startsWith(".")) return written;
      const path = join(paths[folder], name);
      const target = file ?? findImportedFile(path);
      const isUsable =
        target === null
          ? withBrokenAliases
          : leadsTo(written, target, fromFolder);
      return isUsable ? written : relativeSpecifier(fromFolder, path);
    },
    link: (specifier, file, fromFolder) =>
      leadsTo(specifier, file, fromFolder)
        ? specifier
        : relativeSpecifier(fromFolder, withoutScriptExtension(file)),
  };
}

/** Reports whether `storyCoverage.exclude` lists a component file. */
export function isExcluded(
  { config, paths }: Pick<Project, "config" | "paths">,
  file: string,
): boolean {
  const path = displayPath(paths, file);
  return (config.storyCoverage?.exclude ?? []).some(
    (entry) => posix.normalize(toPosixPath(entry)) === path,
  );
}

export function createResult(command: CommandName): CommandResult {
  return {
    command,
    ok: true,
    exitCode: 0,
    created: [],
    updated: [],
    moved: [],
    deleted: [],
    skipped: [],
    themeTokensAdded: [],
    diagnostics: [],
    nextSteps: [],
  };
}

export function errorDiagnostic(id: string, message: string): Diagnostic {
  return { id, severity: "error", message };
}

/** Marks a result as failed. The project has no changes from the command. */
export function refuse(
  result: CommandResult,
  exitCode: ExitCode,
  ...diagnostics: Diagnostic[]
): CommandResult {
  return {
    ...result,
    ok: false,
    exitCode,
    created: [],
    updated: [],
    moved: [],
    deleted: [],
    themeTokensAdded: [],
    diagnostics: [...result.diagnostics, ...diagnostics],
    nextSteps: [],
  };
}

/**
 * Runs a command that changes the app, while no other one does. It first undoes a
 * killed command. A dry run only reports that one, and takes no lock.
 */
export async function changeProject(
  { cwd, dryRun }: SharedCliOptions,
  result: CommandResult,
  change: (isHeld?: () => boolean) => Promise<CommandResult>,
): Promise<CommandResult> {
  if (dryRun) {
    result.diagnostics.push(
      ...describeOpenRecoveries(
        cwd,
        `Run "${formatDesignKitCommand(cwd, result.command)}" without --dry-run. It restores the files first.`,
      ),
    );
    return change();
  }
  // The command refuses a folder that is no app, and leaves nothing in it.
  if (!canLock(cwd)) return change();
  return withFilesLock(cwd, result.command, async (recovery, isHeld) => {
    result.diagnostics.push(...recovery);
    return recovery.some(({ severity }) => severity === "error")
      ? refuse(result, 1)
      : change(isHeld);
  });
}

/**
 * Restores the files and turns the error into a result. `unexpected` describes
 * an error that is not a `CommandFailure`.
 */
export function rollBack(
  result: CommandResult,
  transaction: FileTransaction,
  paths: ResolvedProjectPaths,
  error: unknown,
  unexpected: { exitCode: ExitCode; id: string },
): CommandResult {
  const packagesChanged = installFilesChanged(transaction, paths.appDir);
  const failure =
    error instanceof CommandFailure
      ? error
      : new CommandFailure(
          unexpected.exitCode,
          errorDiagnostic(unexpected.id, errorMessage(error)),
        );
  const diagnostics = [...failure.diagnostics];
  try {
    transaction.rollback();
  } catch (problem) {
    diagnostics.push(
      errorDiagnostic(
        `${result.command}.rollback-failed`,
        errorMessage(problem),
      ),
    );
  }
  diagnostics.push(
    ...describeKeptFiles(paths.appDir, result.command, transaction.kept),
  );
  const refused = refuse(result, failure.exitCode, ...diagnostics);
  if (packagesChanged) {
    const manager = detectPackageManager(paths.appDir);
    refused.nextSteps.push(
      `Run "${manager} install". The restored package.json and lockfile do not list the packages that this command installed, and those packages are still in node_modules.`,
    );
  }
  return refused;
}

/**
 * Reads only the files that an install changes. A failed install may leave
 * folders that cannot be opened, and those must not stop the rollback.
 */
function installFilesChanged(
  transaction: FileTransaction,
  appDir: string,
): boolean {
  return projectFolders(appDir).some((folder) =>
    INSTALL_FILE_NAMES.some((name) => {
      const file = join(folder, name);
      try {
        const original = transaction.original(file);
        return original === null
          ? existsSync(file)
          : !existsSync(file) || !readFileSync(file).equals(original);
      } catch {
        // `promote` does not save these files, because it installs nothing.
        return false;
      }
    }),
  );
}

export function failed(output: CommandOutput): boolean {
  return (
    output.error !== undefined || output.signal !== null || output.status !== 0
  );
}

/** Last lines of a command's output, without terminal colors. */
export function describeOutput(output: CommandOutput): string {
  const text = stripVTControlCharacters(
    [output.stdout, output.stderr].join("\n"),
  )
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-MAX_OUTPUT_LINES)
    .join("\n");
  const status = output.error
    ? `The command did not start. ${output.error.message}`
    : output.signal
      ? `The command stopped on ${output.signal}.`
      : `The command exited with code ${output.status}.`;
  return text ? `${status}\n${text}` : status;
}

/** Path relative to the app directory, with forward slashes. */
export function displayPath(
  paths: Pick<ResolvedProjectPaths, "appDir">,
  file: string,
): string {
  return toPosixPath(relative(paths.appDir, file));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
