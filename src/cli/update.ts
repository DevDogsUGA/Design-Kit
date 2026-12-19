import { posix, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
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
  readComponentsConfig,
} from "../core/paths";
import { SHADCN_VERSION, STORYBOOK_VERSION } from "../core/upstream";
import { KIT_VERSION } from "../core/version";
import {
  combinedOutput,
  downloadCommand,
  emptyResult,
  errorMessage,
  failedResult,
  hasHash,
  normalizePath,
  readManifest,
  renderManagedTemplates,
  runCommand,
  type RunCommandFn,
  runDoctor,
  sha256,
} from "./doctor";
import { ProjectFiles } from "./init";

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
  /** Returns the current shadcn source of a component as `add` installs it. */
  fetchUpstream?: (name: string, appDir: string) => Promise<string>;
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
  try {
    config = migrateConfig(readDesignKitConfig(appDir));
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
  syncTemplates(files, config, result, stderr);
  if (options.checkComponents || options.applyComponents) {
    await syncComponents(files, config, options, deps, result, stderr);
  }
  files.writeConfig(config);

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

function syncTemplates(
  files: ProjectFiles,
  config: DesignKitConfig,
  result: CommandResult,
  stderr: (text: string) => void,
): void {
  for (const { path, content } of renderManagedTemplates(
    files.appDir,
    config,
  )) {
    const current = files.read(path);
    if (current === null) continue;

    const hash = sha256(content);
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
      files.write(path, content);
      warnAboutThemesAddon(files.appDir, content, result);
    }
    config.templateHashes = { ...config.templateHashes, [path]: hash };
  }
}

/** A theme that gained a `.dark` rule needs a package that init left out. */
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
    `Install ${name}@${STORYBOOK_VERSION} as a dev dependency. The theme has a .dark rule now, and .storybook/preview.ts imports that package.`,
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
  const aliases = components.ok
    ? readFolderAliases(components.config, config)
    : undefined;
  const fetchUpstream =
    deps.fetchUpstream ??
    ((name) => fetchWithShadcn(name, appDir, deps.run ?? runCommand));

  for (const [name, { hash }] of Object.entries(
    config.upstreamComponents ?? {},
  )) {
    const path = [ui, draft]
      .map((folder) => posix.join(folder, `${name}.tsx`))
      .find((file) => files.exists(file));
    if (!path) {
      result.skipped.push({ path: name, reason: "missing" });
      continue;
    }

    let upstream: string;
    try {
      upstream = await fetchUpstream(name, appDir);
    } catch (error) {
      failedResult(result, 3, {
        id: "update.component-check-failed",
        message: `shadcn did not return the source of ${name}. ${errorMessage(error)}`,
        file: path,
      });
      result.ok = false;
      result.exitCode = 3;
      continue;
    }

    // `add` records the hash of the file as shadcn wrote it. After that, `add`
    // and `promote` rewrite imports of components that move. Comparing every
    // combination of folders keeps that from looking like an edit.
    const matchesRecorded = (source: string) =>
      importVariants(source, aliases).some((text) => hasHash(text, hash));
    if (matchesRecorded(upstream)) continue;

    const next = setImportFolders(upstream, aliases, (component) =>
      files.exists(posix.join(ui, `${component}.tsx`)) ||
      !files.exists(posix.join(draft, `${component}.tsx`))
        ? "ui"
        : "draft",
    );
    const local = files.read(path)!;
    if (hasHash(local, sha256(next))) {
      // Someone already ported the change.
      recordUpstream(config, name, next);
      continue;
    }

    if (matchesRecorded(local)) {
      if (options.applyComponents) {
        files.write(path, next);
        recordUpstream(config, name, next);
      } else {
        result.nextSteps.push(
          `${path} has an upstream change and no local edits. Run "npx --no design-kit update --apply-components" to apply it.`,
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
        `shadcn ${SHADCN_VERSION}`,
      ),
    );
    result.skipped.push({ path, reason: "modified" });
    result.diagnostics.push({
      id: "update.component-upstream-changed",
      severity: "warning",
      message: `shadcn changed ${name}, and the local file has edits. Port the upstream change by hand. The diff is on stderr.`,
      file: path,
    });
  }
}

function recordUpstream(
  config: DesignKitConfig,
  name: string,
  source: string,
): void {
  config.upstreamComponents = {
    ...config.upstreamComponents,
    [name]: { hash: sha256(source), shadcnVersion: SHADCN_VERSION },
  };
}

/** Import prefixes of the two component folders, such as `~/components/ui`. */
interface FolderAliases {
  ui: string;
  draft: string;
  /** `add` and `promote` may write an import of a sibling file this way. */
  sibling: ".";
}

/** Returns undefined when no alias in components.json covers the drafts. */
function readFolderAliases(
  { aliases, resolved }: ComponentsConfig,
  { paths }: DesignKitConfig,
): FolderAliases | undefined {
  const draft = normalizePath(paths.draft);
  // An alias such as `~/ui` for src/ui also gives the alias of src.
  for (const key of ["components", "ui", "hooks", "utils"] as const) {
    let alias = aliases[key];
    let folder = resolved[key];
    while (alias && folder) {
      if (draft.startsWith(`${folder}/`)) {
        return {
          ui: aliases.ui!,
          draft: `${alias}${draft.slice(folder.length)}`,
          sibling: ".",
        };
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

/** Finds each import of a component in either folder. */
function componentImports(aliases: FolderAliases): RegExp {
  const folders = Object.values(aliases)
    .sort((a, b) => b.length - a.length)
    .map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(["'])(?:${folders.join("|")})/([\\w-]+)\\1`, "g");
}

function setImportFolders(
  source: string,
  aliases: FolderAliases | undefined,
  folderOf: (component: string) => keyof FolderAliases,
): string {
  if (!aliases) return source;
  return source.replace(
    componentImports(aliases),
    (_, quote: string, component: string) =>
      `${quote}${aliases[folderOf(component)]}/${component}${quote}`,
  );
}

/** Limits the number of combinations to 3 to the power of 5, which is 243. */
const MAX_VARIANT_IMPORTS = 5;

/** The source with every combination of folders for the imported components. */
function importVariants(
  source: string,
  aliases: FolderAliases | undefined,
): string[] {
  if (!aliases) return [source];
  const names = new Set(
    [...source.matchAll(componentImports(aliases))].map(
      ([, , component]) => component!,
    ),
  );
  if (names.size > MAX_VARIANT_IMPORTS) return [source];
  let choices: Record<string, keyof FolderAliases>[] = [{}];
  for (const name of names) {
    choices = choices.flatMap((choice) =>
      (["ui", "draft", "sibling"] as const).map((folder) => ({
        ...choice,
        [name]: folder,
      })),
    );
  }
  return choices.map((choice) =>
    setImportFolders(source, aliases, (component) => choice[component]!),
  );
}

/**
 * Reads a component from a dry run of the pinned shadcn. shadcn prints the
 * file inside a box, so this removes the two border characters of each line.
 */
async function fetchWithShadcn(
  name: string,
  appDir: string,
  run: RunCommandFn,
): Promise<string> {
  const { command, args } = downloadCommand(
    appDir,
    detectPackageManager(appDir),
    `shadcn@${SHADCN_VERSION}`,
    ["add", name, "--yes", "--dry-run", "--view", `${name}.tsx`],
  );
  const output = await run(command, args, { cwd: appDir });
  const lines = output.stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("│ ┌"));
  const end = lines.findIndex((line) => line.startsWith("│ └"));
  if (output.exitCode !== 0 || start === -1 || end <= start) {
    throw new Error(combinedOutput(output));
  }
  return lines
    .slice(start + 1, end)
    .map((line) => line.slice("│ │ ".length))
    .join("\n");
}
