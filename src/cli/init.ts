import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, posix, resolve } from "node:path";
import {
  applyEdits,
  findNodeAtLocation,
  type JSONPath,
  modify,
  parse,
  type ParseError,
  parseTree,
} from "jsonc-parser";
import picomatch from "picomatch";
import semver from "semver";
import type * as TsMorph from "ts-morph";
import { peerDependencies } from "../../package.json";
import type {
  CommandResult,
  Diagnostic,
  RunAddFn,
  SharedCliOptions,
} from "../core/cli-types";
import {
  BASE_NAMES,
  DEFAULT_STYLE,
  readBase,
  type ShadcnBase,
} from "../core/bases";
import {
  findBases,
  findPlainThemes,
  planComponentsFile,
} from "../plugins/shadcn/components-file";
import {
  COLOR_SCHEMES,
  type ColorScheme,
  CONFIG_FILE_NAME,
  DEFAULT_PATHS,
  DEFAULT_STARTER_COMPONENTS,
  type DesignKitConfig,
  DesignKitConfigError,
  readDesignKitConfig,
  validateDesignKitConfig,
  writeDesignKitConfig,
} from "../core/config";
import {
  isInteractive,
  PromptCancelledError,
  promptOutput,
  type TerminalState,
} from "../core/notifier";
import {
  type ComponentsConfig,
  detectPackageManager,
  detectPackageManagerMetadata,
  findGitRoot,
  findIndexFolder,
  findMissingAliases,
  formatDesignKitCommand,
  formatLocalCommand,
  listPackages,
  namesFile,
  type PackageManager,
  readComponentsConfig,
  resolveTsconfigAlias,
} from "../core/paths";
import {
  findStories,
  isComponentType,
  listNames,
} from "../core/find-component";
import { STATE_FOLDER } from "../core/recovery";
import {
  findStorybookFramework,
  REACT_VITE,
  storybookUsesVite,
} from "../core/storybook-framework";
import {
  findImportedFile,
  moduleExports,
  toPosixPath,
  withoutScriptExtension,
} from "../core/stories";
import {
  CN_VERSION,
  SHADCN_VERSION,
  STORYBOOK_PACKAGES,
  STORYBOOK_VERSION,
  TAG_BADGES_VERSION,
} from "../core/upstream";
import {
  readThemeCssFiles,
  resolvePackageCss,
  resolveThemeCssEntries,
} from "../core/theme-files";
import { FileConflict, withFileTransaction } from "../core/transaction";
import { KIT_VERSION } from "../core/version";
import { hasTailwind } from "../core/tailwind";
import { REVIEW_ADDON } from "../storybook/review-settings";
import { hasToken, parseTheme } from "../theme/parse";
import { detectFramework, findPlugin } from "../plugins";
import { hasCode } from "../review/lock";
import {
  CN_MODULE,
  CN_TABLES,
  combinedOutput,
  detectColorSchemes,
  downloadCommand,
  emptyResult,
  errorMessage,
  failedResult,
  findConfigFile,
  findLocalUtils,
  foldersOutsideSrc,
  hasHash,
  hasThemeSwitcher,
  localCommand,
  type Manifest,
  otherFramework,
  normalizePath,
  readCnAlias,
  readManifest,
  readTemplate,
  readText,
  readThemeInfo,
  relativeImport,
  renderManagedTemplates,
  type RenderedTemplate,
  replaceOnce,
  runCommand,
  type RunCommandFn,
  runDoctor,
  sha256,
  SKILL_SHIM_FILES,
  type ThemeInfo,
  toAppPath,
} from "./doctor";

export interface InitOptions extends SharedCliOptions {
  /** Starter components. Without it, an interactive run shows a checklist. */
  components?: string[] | "none";
  /**
   * Without it, an interactive run asks. Any other run keeps the schemes in
   * design-kit.json, or detects them from the theme CSS.
   */
  colorSchemes?: ColorScheme[];
  /**
   * The CSS file with the variables of the app, for an app that has no
   * design-kit.json and no components.json. Default: the only such file.
   */
  theme?: string;
  /**
   * The library below the components, for an app that has no components.json.
   * Default: the one that the app imports, or else Base UI.
   */
  base?: ShadcnBase;
  /** Any name. Default: what a plugin in `src/plugins/` detects. */
  framework?: string;
  packageManager?: PackageManager;
  /** Default: "auto", which configures `cn` when the theme has custom names. */
  customTokens?: "auto" | "on" | "off";
  /** False when the user passed --no-install. */
  install: boolean;
  /** False when the user passed --no-skills. */
  skills: boolean;
  /**
   * True when the user passed --disable-telemetry. It writes
   * `disableTelemetry: true` to design-kit.json. A later run without the flag
   * keeps the value in the file.
   */
  disableTelemetry?: boolean;
  /**
   * False when the user passed --no-prepare. Default: true. npm, pnpm, Bun, and
   * Yarn 1 run the `prepare` script after an install. Yarn 4 runs only
   * `preinstall`, `install`, and `postinstall` for a workspace.
   */
  prepare?: boolean;
  runAdd?: RunAddFn;
}

/** Side effects of `init`. Tests replace them. */
export interface InitDeps {
  run?: RunCommandFn;
  terminal?: TerminalState;
  /** Returns a symbol when the user cancels. */
  selectComponents?: (
    available: readonly string[],
    selected: readonly string[],
  ) => Promise<string[] | symbol>;
  /** Returns a symbol when the user cancels. */
  selectColorSchemes?: (
    selected: readonly ColorScheme[],
  ) => Promise<ColorScheme[] | symbol>;
  /** Returns a symbol when the user cancels. */
  selectBase?: (bases: readonly ShadcnBase[]) => Promise<ShadcnBase | symbol>;
  /** Returns a symbol when the user cancels. */
  selectTheme?: (files: readonly string[]) => Promise<string | symbol>;
}

/** Offered by the checklist, but not selected. */
const OPTIONAL_STARTER_COMPONENTS = [
  "dropdown-menu",
  "sheet",
  "skeleton",
  "table",
  "tabs",
  "tooltip",
];

/**
 * Sets up Design-Kit in one app. A second run with the same flags changes
 * nothing, and no run overwrites a file that someone edited. Throws
 * `PromptCancelledError` when the user cancels a prompt, which happens before the
 * first write.
 */
export async function runInit(
  options: InitOptions,
  deps: InitDeps = {},
): Promise<CommandResult> {
  const result = emptyResult("init");
  try {
    return await initialize(options, deps, result);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return failedResult(result, 2, {
      id: "config.invalid",
      message: error.message,
      file: CONFIG_FILE_NAME,
    });
  }
}

async function initialize(
  options: InitOptions,
  deps: InitDeps,
  result: CommandResult,
): Promise<CommandResult> {
  const appDir = resolve(options.cwd);
  const { dryRun } = options;
  const run = deps.run ?? runCommand;
  const files = new ProjectFiles(appDir, dryRun, result);

  // 1. Detect the project.
  if (!existsSync(join(appDir, "package.json"))) {
    return failedResult(result, 2, {
      id: "init.unsupported-project",
      message: `${appDir} has no package.json.`,
    });
  }
  const framework = options.framework ?? detectFramework(appDir) ?? undefined;
  const plugin = findPlugin(framework);
  const packageManager = options.packageManager ?? detectPackageManager(appDir);
  /** Null for React with Vite, which the kit sets up itself. */
  const ownStorybook = otherFramework(appDir);
  const usesReactVite =
    findStorybookFramework(appDir) === REACT_VITE ||
    (plugin !== null && !usesOtherLibrary(appDir));
  if (ownStorybook === null && !usesReactVite) {
    const { command, args } = downloadCommand(
      appDir,
      packageManager,
      "storybook@latest",
      ["init"],
    );
    return failedResult(result, 2, {
      id: "init.unsupported-project",
      message: `The app has no Storybook, and Design-Kit installs it only for React with Vite or vinext. Run "${[command, ...args].join(" ")}" first, which finds the Storybook package for the framework of this app. Then run init again. Nothing was changed.`,
      file: "package.json",
    });
  }
  const hasStoryTests =
    ownStorybook === null || storybookUsesVite(appDir, ownStorybook);
  // Check this before the first write, so an invalid file changes nothing.
  const existingConfig = existsSync(join(appDir, CONFIG_FILE_NAME))
    ? readDesignKitConfig(appDir)
    : null;
  const filePaths = existingConfig
    ? describeFilePaths(appDir, existingConfig.paths)
    : [];
  if (filePaths.length > 0) {
    return failedResult(result, 2, {
      id: "config.invalid",
      message: `${filePaths.join(" ")} Correct design-kit.json, and run init again.`,
      file: CONFIG_FILE_NAME,
    });
  }
  let components = readComponentsConfig(appDir);
  const given = options.theme && normalizePath(options.theme);
  const known =
    existingConfig?.paths.theme ??
    (components.ok ? normalizePath(components.config.theme) : undefined);
  const wrongTheme = describeWrongTheme(appDir, given, known);
  if (wrongTheme !== null) {
    return failedResult(result, 2, {
      id: "init.wrong-theme",
      message: wrongTheme,
      file: options.theme,
    });
  }
  const isPlain =
    !components.ok &&
    components.reason === "missing" &&
    !findPlainThemes(appDir).importsTailwind &&
    !hasTailwind(appDir, known ?? given ?? null);
  if (isPlain && Array.isArray(options.components)) {
    return failedResult(result, 2, {
      id: "init.no-tailwind",
      message:
        "--components installs components of shadcn, which need Tailwind CSS. No package.json and no CSS file of this app names Tailwind CSS. Run init without --components, or install Tailwind CSS first. Nothing was changed.",
    });
  }
  if (isPlain && options.customTokens === "on") {
    return failedResult(result, 2, {
      id: "init.no-tailwind",
      message:
        "--custom-tokens on configures cn for the classes of Tailwind CSS. No package.json and no CSS file of this app names Tailwind CSS. Run init without that flag. Nothing was changed.",
    });
  }
  if (isPlain && options.base) {
    return failedResult(result, 2, {
      id: "init.no-tailwind",
      message:
        "--base chooses the library of the components of shadcn, which need Tailwind CSS. No package.json and no CSS file of this app names Tailwind CSS. Run init without --base. Nothing was changed.",
    });
  }
  const needsBase =
    !isPlain && !components.ok && components.reason === "missing";
  const bases = needsBase
    ? findBases(appDir)
    : components.ok
      ? [components.config.base]
      : [];
  const wrongBase = describeWrongBase(options.base, bases, components.ok);
  if (wrongBase !== null) {
    return failedResult(result, 2, {
      id: "init.wrong-base",
      message: wrongBase,
      file: components.ok ? "components.json" : undefined,
    });
  }
  const starters = isPlain ? [] : await chooseComponents(options, deps);
  if (starters === null) {
    return failedResult(result, 2, {
      id: "init.missing-flag",
      message:
        "This run cannot show the component checklist. Pass --components <list>, --components none, or --yes for the default set.",
    });
  }

  // A new design-kit.json gets its folders from these aliases.
  const missingAliases =
    components.ok && !existingConfig
      ? findMissingAliases(appDir, components.config)
      : [];
  if (missingAliases.length > 0) {
    return failedResult(result, 2, {
      id: "components.invalid",
      message: `${missingAliases.map(({ message }) => message).join(" ")} Add the entry or change the alias in components.json, and run init again.`,
      file: "components.json",
    });
  }
  let configuredTheme = existingConfig?.paths.theme ?? given;
  if (isPlain && !configuredTheme) {
    const { themes } = findPlainThemes(appDir);
    const chosen = await chooseTheme(themes, options, deps);
    if (chosen === null) {
      return failedResult(result, 2, {
        id: "init.missing-flag",
        message: `${themes.length === 0 ? "No CSS file of the app sets a custom property, such as --color-text" : `Several CSS files set custom properties: ${themes.join(", ")}`}. Pass --theme <file> with the CSS file that has the variables of the app. Nothing was changed.`,
      });
    }
    configuredTheme = chosen;
  }
  const base = needsBase ? await chooseBase(bases, options, deps) : null;
  if (needsBase && base === null) {
    return failedResult(result, 2, {
      id: "init.missing-flag",
      message: `The app imports components of ${listBases(bases)}. Pass --base ${bases.join(" or --base ")} for the one that new components use. Nothing was changed.`,
    });
  }
  const plan =
    base === null
      ? null
      : planComponentsFile(appDir, base, plugin?.rsc ?? false, configuredTheme);
  if (plan?.kind === "stop") {
    return failedResult(result, 2, {
      id: "components.invalid",
      message: plan.message,
      file: "components.json",
    });
  }
  const needsShadcn = plan?.kind === "shadcn" && options.install;
  const newStyle = base === null ? "" : `${base}-${DEFAULT_STYLE}`;
  // A dry run cannot read the file that shadcn would write.
  if (plan?.kind === "write" || (plan && needsShadcn && dryRun)) {
    components = plan.components;
  }
  const readThemePath = () =>
    configuredTheme ?? themePath(components.ok ? components.config : undefined);
  let chosenSchemes = options.colorSchemes;
  if (
    !chosenSchemes &&
    !dryRun &&
    (components.ok || needsShadcn || isPlain) &&
    isInteractive(options, deps.terminal)
  ) {
    // Ask before shadcn init runs, so that cancelling writes nothing. The theme
    // file that shadcn init writes has a .dark rule.
    chosenSchemes = await chooseColorSchemes(
      existingConfig?.colorSchemes ??
        (needsShadcn
          ? COLOR_SCHEMES
          : detectColorSchemes(appDir, readThemePath())),
      deps,
    );
  }

  // 2. Run shadcn init in an app without styles of its own.
  if (needsShadcn) {
    if (dryRun) {
      result.created.push("components.json");
      result.nextSteps.push(
        `A real run starts "shadcn init" with the preset nova. The components are for ${BASE_NAMES[readBase(newStyle)]}. It also adds packages, writes variables to the global CSS file, and can load a font in the root layout.`,
      );
    } else {
      const { command, args } = downloadCommand(
        appDir,
        packageManager,
        `shadcn@${SHADCN_VERSION}`,
        [
          "init",
          "--yes",
          "--base",
          readBase(newStyle),
          "--css-variables",
          "--no-monorepo",
          // Without a preset, shadcn asks for one, and nobody can answer here.
          "--preset",
          DEFAULT_STYLE,
        ],
      );
      const output = await run(command, args, { cwd: appDir, echo: true });
      // shadcn can exit 0 without writing anything.
      if (output.exitCode !== 0 || !files.exists("components.json")) {
        return failedResult(result, 3, {
          id: "init.shadcn-failed",
          message: `"shadcn init" did not create components.json:\n${combinedOutput(output)}`,
        });
      }
      result.created.push("components.json");
      result.nextSteps.push(
        "Before you commit, review what shadcn init changed: package.json, the global CSS file, and the root layout, where it can load a font.",
      );
      components = readComponentsConfig(appDir);
    }
  }
  if (!components.ok && !isPlain) {
    return failedResult(result, 2, {
      id: "components.invalid",
      message: components.message,
      file: "components.json",
    });
  }

  // 3. Write design-kit.json, and components.json when shadcn did not.
  let theme: ThemeInfo;
  try {
    theme = readThemeInfo(appDir, readThemePath());
  } catch (error) {
    return failedResult(result, 2, {
      id: "config.invalid",
      message: `The theme file cannot be parsed. ${errorMessage(error)}`,
      file: readThemePath(),
    });
  }
  // The preset has both schemes.
  if (needsShadcn && dryRun && !existingConfig) {
    chosenSchemes ??= [...COLOR_SCHEMES];
  }
  const colorSchemes = chosenSchemes
    ? COLOR_SCHEMES.filter((scheme) => chosenSchemes.includes(scheme))
    : (existingConfig?.colorSchemes ??
      detectColorSchemes(appDir, readThemePath()));
  const { packageManager: _, ...baseConfig } = existingConfig
    ? { ...existingConfig, colorSchemes }
    : createConfig(appDir, {
        framework,
        components: components.ok ? components.config : undefined,
        theme: readThemePath(),
        colorSchemes,
      });
  // Without a lockfile or a packageManager field, design-kit.json keeps the
  // choice, so that doctor, update, and skill name the same runner as the
  // files that init writes. Once the project has one, the key goes away.
  const recordedPackageManager =
    detectPackageManagerMetadata(appDir) === null
      ? (options.packageManager ?? existingConfig?.packageManager)
      : undefined;
  const config: DesignKitConfig = {
    ...baseConfig,
    ...(options.disableTelemetry ? { disableTelemetry: true } : {}),
    ...(recordedPackageManager
      ? { packageManager: recordedPackageManager }
      : {}),
  };
  if (plan?.kind === "write") {
    files.write("components.json", plan.text);
    result.nextSteps.push(
      `Check components.json. init used the CSS file ${readThemePath()}, the import alias of tsconfig.json, and the style ${newStyle}. It did not run "shadcn init", which can change the styles of an app.`,
    );
  }
  files.writeConfig(config);

  // A project with its own cn helper at aliases.utils needs no cn package.
  // As in `add`, a helper that shadcn wrote in this run does not count. This
  // also runs before configureCn writes src/lib/cn.ts.
  const customTokens = isPlain ? "off" : (options.customTokens ?? "auto");
  const usesCn = !isPlain;
  const localUtils =
    customTokens !== "on" && !needsShadcn && components.ok
      ? findLocalUtils(appDir, components.config)
      : null;

  // 4. Install packages.
  const installed = await installPackages({
    appDir,
    packageManager,
    hasThemeSwitcher: hasThemeSwitcher(colorSchemes),
    ownStorybook,
    hasStoryTests,
    withCn: usesCn && localUtils === null,
    run: options.install && !dryRun ? run : null,
    result,
  });
  if (!installed.ok) {
    return failedResult(result, 3, {
      id: "init.install-failed",
      message: `"${installed.command}" failed:\n${installed.output}`,
    });
  }

  // 5 to 8. Configure the tools.
  const { text, spacing } = theme.customNames;
  const useCustomTokens =
    localUtils === null &&
    (customTokens === "on" ||
      (customTokens === "auto" && text.length + spacing.length > 0));
  const cnPlugin = useCustomTokens ? renderCnPlugin(config) : null;
  const cnAlias =
    cnPlugin !== null &&
    (await configureCn(files, config, cnPlugin, packageManager, result));

  const templates = renderManagedTemplates(appDir, config, packageManager);
  const writeTemplates = (filter: (template: RenderedTemplate) => boolean) =>
    templates.filter(filter).forEach((template) => {
      writeTemplate(files, config, template, result);
    });
  writeTemplates(({ path }) => path.startsWith(".storybook/"));
  files.write(
    ".gitignore",
    // Prettier reads this file, and not the one inside the folder.
    addLines(files.read(".gitignore") ?? "", [
      "storybook-static",
      STATE_FOLDER,
    ]),
  );

  const hasUnitProject =
    hasStoryTests &&
    (await configureVitest(
      files,
      readAliases(appDir, components.ok ? components.config : undefined),
      cnAlias ? cnPlugin : null,
      result,
    ));
  if (hasUnitProject)
    await checkTestInclude(files, config.paths.foundations, result);
  configurePackageJson(files, {
    hasUnitProject,
    hasStoryTests,
    addPrepare: options.prepare ?? true,
  });
  await configureEslint(files, cnAlias, usesCn && localUtils === null, result);
  checkTsconfigFiles(files, result);

  // 9. Write the design files.
  writeDesignFiles(files, config, result);
  writeTemplates(({ path }) =>
    path.startsWith(`${normalizePath(config.paths.foundations)}/`),
  );
  await checkContrastExports(files, config, result);

  // 10. Create both component folders. createConfig did step 11.
  for (const folder of [config.paths.ui, config.paths.draft]) {
    const directory = join(appDir, folder);
    if (!existsSync(directory) || readdirSync(directory).length === 0) {
      files.write(posix.join(folder, ".gitkeep"), "");
    }
  }
  files.writeConfig(config);

  // 12. Add the starter set.
  let added: CommandResult | undefined;
  if (starters.length > 0 && !options.install) {
    // `add` downloads shadcn and installs packages.
    result.nextSteps.push(
      `Install starter components: ${formatDesignKitCommand(appDir, `add ${starters.map(quoteArgument).join(" ")}`, packageManager)}`,
    );
  } else if (starters.length > 0 && options.runAdd && !dryRun) {
    added = await options.runAdd({
      cwd: appDir,
      yes: true,
      json: options.json,
      dryRun,
      components: starters,
      withStoryDeps: false,
      stories: true,
    });
    mergeResult(result, added);
    // `add` records upstream hashes in the same file.
    Object.assign(config, readDesignKitConfig(appDir));
  }

  // 13. Install the skills.
  if (options.skills) {
    const changedByStorybook = await installStorybookSkills(
      files,
      options.install && !dryRun ? run : null,
      packageManager,
      result,
    );
    writeTemplates(({ path }) => SKILL_SHIM_FILES.includes(path));
    for (const file of INSTRUCTION_FILES) {
      const current = files.read(file);
      if (
        current !== null ||
        file === "AGENTS.md" ||
        changedByStorybook.includes(file)
      ) {
        files.write(file, addSkillPointer(current ?? ""));
      }
    }
    files.writeConfig(config);
  }

  if (readManifest(appDir).devDependencies?.prettier && !dryRun) {
    const edited = result.updated.filter((path) =>
      /\.([cm]?[jt]s|json)$/.test(path),
    );
    if (edited.length > 0) {
      result.nextSteps.push(`Run Prettier on ${edited.join(", ")}.`);
    }
  }

  // 14. Write the cn tables, which git ignores. The local cn module needs them.
  if (cnAlias && !dryRun && !files.exists(CN_TABLES)) {
    const args = ["run", "cn:build"];
    const built =
      options.install &&
      (await run(packageManager, args, { cwd: appDir, echo: true }))
        .exitCode === 0;
    if (!built) {
      result.nextSteps.push(
        `Write the cn tables: ${packageManager} ${args.join(" ")}`,
      );
    }
  }

  if (plugin === null)
    result.nextSteps.push(
      `Design-Kit has no plugin for ${framework === undefined ? "the framework of this app" : `the framework "${framework}"`}. So the studio shows no pages of the site, and "add" writes no stories. Everything else works.`,
    );
  if (isPlain)
    result.nextSteps.push(
      `The app does not use Tailwind CSS. So init wrote no components.json and installed no components, and the lint rules for its classes are off. The theme file is ${config.paths.theme}.`,
    );
  if (!hasStoryTests)
    result.nextSteps.push(
      `Storybook uses ${ownStorybook}, which does not build with Vite, so there are no story tests in the terminal. The checks in the studio still run.`,
    );
  if (ownStorybook !== null) {
    const main = findConfigFile(appDir, ".storybook/main");
    const text = main === null ? null : files.read(main);
    if (main !== null && !text?.includes("@devdogsuga/design-kit/"))
      result.nextSteps.push(
        `init did not change ${main}. Add "${REVIEW_ADDON}" as the last addon there, or use createStorybookMain({ framework: "${ownStorybook}" }) from "@devdogsuga/design-kit/storybook/base". The preview file can use createStorybookPreview from the same entry.`,
      );
  }

  // 15. Run doctor. Its findings do not change the exit code.
  if (!dryRun) {
    const { diagnostics } = await runDoctor(
      {
        ...options,
        packageManager,
        strict: false,
        skipStorybook: !options.install,
      },
      { run },
    );
    result.diagnostics.push(...diagnostics);
  }
  if (added && !added.ok) {
    return { ...result, ok: false, exitCode: added.exitCode };
  }
  return result;
}

/** Packages of a library for user interfaces that is not React. */
const OTHER_LIBRARIES = [
  ...["vue", "svelte", "solid-js", "preact", "lit", "astro", "@angular/core"],
  ...["@builder.io/qwik", "@qwik.dev/core"],
];

/** True for an app that has such a library and does not list React. */
function usesOtherLibrary(appDir: string): boolean {
  const packages = listPackages(appDir);
  return (
    !("react" in packages) && OTHER_LIBRARIES.some((name) => name in packages)
  );
}

/** Returns null when a run that cannot prompt lacks --components and --yes. */
async function chooseComponents(
  options: InitOptions,
  deps: InitDeps,
): Promise<string[] | null> {
  if (options.components === "none") return [];
  if (options.components) return options.components;
  if (options.yes) return [...DEFAULT_STARTER_COMPONENTS];
  if (!isInteractive(options, deps.terminal)) return null;

  const select = deps.selectComponents ?? promptForComponents;
  const selected = await select(
    [...DEFAULT_STARTER_COMPONENTS, ...OPTIONAL_STARTER_COMPONENTS],
    DEFAULT_STARTER_COMPONENTS,
  );
  if (typeof selected === "symbol") throw new PromptCancelledError();
  return selected;
}

async function promptForComponents(
  available: readonly string[],
  selected: readonly string[],
): Promise<string[] | symbol> {
  const { multiselect } = await import("@clack/prompts");
  return multiselect<string>({
    message: "Which components should start as drafts?",
    options: available.map((value) => ({ value })),
    initialValues: [...selected],
    required: false,
    output: promptOutput(),
  });
}

/**
 * Why `given`, the value of --theme, cannot be the theme. `known` is the file in
 * design-kit.json or components.json. Null when nothing is wrong.
 */
function describeWrongTheme(
  appDir: string,
  given: string | undefined,
  known: string | undefined,
): string | null {
  if (given === undefined) return null;
  if (known !== undefined && normalizePath(known) !== given)
    return `The app already has the theme file ${known}. Change it in design-kit.json, and in components.json if the app has that file, or run init without --theme. Nothing was changed.`;
  if (!given.endsWith(".css") || readText(join(appDir, given)) === null)
    return `--theme has to be a CSS file of the app, and ${given} is not one. Nothing was changed.`;
  return null;
}

const listBases = (bases: readonly ShadcnBase[]): string =>
  bases.map((base) => BASE_NAMES[base]).join(" and ");

/**
 * Why `given`, the value of --base, cannot be the base. `bases` are those that
 * the app has. Null when nothing is wrong.
 */
function describeWrongBase(
  given: ShadcnBase | undefined,
  bases: readonly ShadcnBase[],
  isConfigured: boolean,
): string | null {
  if (given === undefined || bases.length === 0 || bases.includes(given))
    return null;
  return isConfigured
    ? `The style in components.json is for ${listBases(bases)}, and init does not change it. Run init without --base. Nothing was changed.`
    : `The app imports components of ${listBases(bases)}, so new components cannot be for ${BASE_NAMES[given]}. Run init without --base. Nothing was changed.`;
}

/** Null when a run that cannot prompt has no single base. */
async function chooseBase(
  bases: readonly ShadcnBase[],
  options: InitOptions,
  deps: InitDeps,
): Promise<ShadcnBase | null> {
  if (options.base) return options.base;
  const [first = "base", ...others] = bases;
  if (others.length === 0) return first;
  if (!isInteractive(options, deps.terminal)) return null;
  const chosen = await (deps.selectBase ?? promptForBase)(bases);
  if (typeof chosen === "symbol") throw new PromptCancelledError();
  return chosen;
}

async function promptForBase(
  bases: readonly ShadcnBase[],
): Promise<ShadcnBase | symbol> {
  const { select } = await import("@clack/prompts");
  return select<ShadcnBase>({
    message:
      "The app has components of more than one library. Which one do new components use?",
    options: bases.map((value) => ({ value, label: BASE_NAMES[value] })),
    output: promptOutput(),
  });
}

/** Null when a run that cannot prompt has no single file. */
async function chooseTheme(
  files: readonly string[],
  options: InitOptions,
  deps: InitDeps,
): Promise<string | null> {
  const [first, ...others] = files;
  if (first === undefined) return null;
  if (others.length === 0) return first;
  if (!isInteractive(options, deps.terminal)) return null;
  const chosen = await (deps.selectTheme ?? promptForTheme)(files);
  if (typeof chosen === "symbol") throw new PromptCancelledError();
  return chosen;
}

async function promptForTheme(
  files: readonly string[],
): Promise<string | symbol> {
  const { select } = await import("@clack/prompts");
  return select<string>({
    message: "Which CSS file has the variables of the app?",
    options: files.map((value) => ({ value })),
    output: promptOutput(),
  });
}

async function chooseColorSchemes(
  selected: readonly ColorScheme[],
  deps: InitDeps,
): Promise<ColorScheme[]> {
  const select = deps.selectColorSchemes ?? promptForColorSchemes;
  const schemes = await select(selected);
  if (typeof schemes === "symbol") throw new PromptCancelledError();
  return schemes;
}

async function promptForColorSchemes(
  selected: readonly ColorScheme[],
): Promise<ColorScheme[] | symbol> {
  const { multiselect } = await import("@clack/prompts");
  return multiselect<ColorScheme>({
    message: "Which color schemes does this app support?",
    options: COLOR_SCHEMES.map((value) => ({ value })),
    initialValues: [...selected],
    required: true,
    output: promptOutput(),
  });
}

/**
 * Describes each component folder of design-kit.json that names a file. An
 * earlier `init` took such a path from an alias for an index file.
 */
function describeFilePaths(
  appDir: string,
  paths: DesignKitConfig["paths"],
): string[] {
  return (["ui", "draft", "hooks", "components"] as const).flatMap((key) => {
    const path = paths[key];
    if (!namesFile(join(appDir, path))) return [];
    const folder = findIndexFolder(path);
    return [
      `paths.${key} in design-kit.json is the file ${path}, but it has to be a folder${folder === null ? "" : `, such as "${toPosixPath(folder)}"`}.`,
    ];
  });
}

/** The theme file of a new config. */
function themePath(components: ComponentsConfig | undefined): string {
  return normalizePath(components?.theme ?? "src/index.css");
}

function createConfig(
  appDir: string,
  {
    framework,
    components,
    theme,
    colorSchemes,
  }: {
    framework: string | undefined;
    components: ComponentsConfig | undefined;
    theme: string;
    colorSchemes: ColorScheme[];
  },
): DesignKitConfig {
  const { ui, hooks } = components?.resolved ?? {};
  const paths = {
    ...DEFAULT_PATHS,
    ui: normalizePath(ui ?? DEFAULT_PATHS.ui),
    routes: findPlugin(framework)?.routes ?? DEFAULT_PATHS.routes,
    hooks: normalizePath(hooks ?? DEFAULT_PATHS.hooks),
    theme: normalizePath(theme),
  };
  // Only a new config gets a baseline. A later run must not hide a new gap.
  const exclude = listComponentsWithoutStory(appDir, paths.ui);
  const config: DesignKitConfig = {
    $schema: "./node_modules/@devdogsuga/design-kit/schema.json",
    schemaVersion: 1,
    kitVersion: KIT_VERSION,
    ...(framework !== undefined && { framework }),
    colorSchemes,
    paths,
    ...(exclude.length > 0 ? { storyCoverage: { exclude } } : {}),
    templateHashes: {},
  };
  const validation = validateDesignKitConfig(config);
  if (!validation.ok) {
    throw new DesignKitConfigError(CONFIG_FILE_NAME, validation.errors);
  }
  return config;
}

function listComponentsWithoutStory(appDir: string, ui: string): string[] {
  const folder = join(appDir, ui);
  return listNames(folder)
    .filter(
      (name) =>
        isComponentType(name) && findStories(join(folder, name)).length === 0,
    )
    .map((name) => posix.join(ui, name));
}

/**
 * Reads and writes files of the app and lists each change in the result. In a
 * dry run it keeps the new content in memory, so later steps see it.
 */
export class ProjectFiles {
  private readonly planned = new Map<string, string>();

  constructor(
    readonly appDir: string,
    readonly dryRun: boolean,
    private readonly result: CommandResult,
  ) {}

  read(path: string): string | null {
    return this.planned.get(path) ?? readText(join(this.appDir, path));
  }

  exists(path: string): boolean {
    return this.read(path) !== null;
  }

  write(path: string, content: string): void {
    const current = this.read(path);
    if (current === content) return;
    this.record(path, current === null);
    if (this.dryRun) {
      this.planned.set(path, content);
      return;
    }
    const file = join(this.appDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  /** Creates a file. False when one is there by now, which stays as it is. */
  create(path: string, content: string): boolean {
    if (this.dryRun) {
      if (this.exists(path)) return false;
      this.planned.set(path, content);
    } else {
      const file = join(this.appDir, path);
      mkdirSync(dirname(file), { recursive: true });
      try {
        writeFileSync(file, content, { flag: "wx" });
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        throw error;
      }
    }
    this.record(path, true);
    return true;
  }

  /**
   * Replaces a file whose text was `compared` when someone decided about it.
   * Returns the conflict when it has another text by the moment of the write.
   * That text stays, at the path or in the `copy` of the conflict.
   */
  async replace(
    path: string,
    compared: string,
    content: string,
  ): Promise<FileConflict | null> {
    if (this.dryRun) {
      this.write(path, content);
      return null;
    }
    try {
      await withFileTransaction([], (transaction) =>
        transaction.write(
          join(this.appDir, path),
          content,
          Buffer.from(compared),
        ),
      );
    } catch (error) {
      if (error instanceof FileConflict) return error;
      throw error;
    }
    this.record(path, false);
    return null;
  }

  /** Keeps the comments and formatting of an existing design-kit.json. */
  writeConfig(config: DesignKitConfig): void {
    const before = this.read(CONFIG_FILE_NAME);
    if (
      before !== null &&
      JSON.stringify(sortKeys(parse(before))) ===
        JSON.stringify(sortKeys(config))
    ) {
      return;
    }
    this.record(CONFIG_FILE_NAME, before === null);
    if (this.dryRun) {
      this.planned.set(CONFIG_FILE_NAME, JSON.stringify(config, null, 2));
    } else {
      writeDesignKitConfig(this.appDir, config);
    }
  }

  private record(path: string, isNew: boolean): void {
    const { created, updated } = this.result;
    if (created.includes(path) || updated.includes(path)) return;
    (isNew ? created : updated).push(path);
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}

/**
 * Creates a generated file and records its hash. It never records the hash of
 * a file with other content, because `update` would then overwrite that file.
 */
function writeTemplate(
  files: ProjectFiles,
  config: DesignKitConfig,
  { path, content }: RenderedTemplate,
  result: CommandResult,
): void {
  // .storybook/main.js and .storybook/main.ts must not both exist.
  const stem = path.startsWith(".storybook/") ? path.replace(/\.ts$/, "") : "";
  const other = stem ? findConfigFile(files.appDir, stem) : null;
  const target = other ?? path;

  const current = files.read(target);
  const hash = sha256(content);
  const recorded = config.templateHashes?.[path];
  if (current !== null && !(target === path && hasHash(current, hash))) {
    const untouched = recorded !== undefined && hasHash(current, recorded);
    const reason = untouched ? "outdated" : "modified";
    result.skipped.push({ path: target, reason });
    return;
  }
  if (current === null && !files.create(path, content)) {
    result.skipped.push({ path, reason: "modified" });
    return;
  }
  config.templateHashes = { ...config.templateHashes, [path]: hash };
}

interface WantedPackage {
  name: string;
  /** Exact version or range. Without it, any installed version is enough. */
  version?: string;
}

async function installPackages(context: {
  appDir: string;
  packageManager: PackageManager;
  hasThemeSwitcher: boolean;
  /** The framework package of a Storybook that is not for React with Vite. */
  ownStorybook: string | null;
  hasStoryTests: boolean;
  /** False without Tailwind CSS, and for a project with its own cn helper. */
  withCn: boolean;
  /** Null when this run must not install anything. */
  run: RunCommandFn | null;
  result: CommandResult;
}): Promise<{ ok: true } | { ok: false; command: string; output: string }> {
  const { appDir, packageManager, run, result } = context;
  const manifest = readManifest(appDir);
  const missing = (
    packages: WantedPackage[],
    ...fields: ("dependencies" | "devDependencies")[]
  ) =>
    packages
      .filter(
        ({ name, version }) =>
          !fields.some((field) =>
            acceptsVersion(manifest[field]?.[name], version),
          ),
      )
      .map(({ name, version }) => (version ? `${name}@${version}` : name));

  const dependencies = missing(
    context.withCn ? [{ name: "cn", version: CN_VERSION }] : [],
    "dependencies",
  );
  const devDependencies = missing(
    [
      { name: "@devdogsuga/design-kit", version: KIT_VERSION },
      ...storybookPackages(context).map((name) => ({
        name,
        version: STORYBOOK_VERSION,
      })),
      { name: "storybook-addon-tag-badges", version: TAG_BADGES_VERSION },
      ...vitestPackages(appDir, manifest, context.hasStoryTests),
    ],
    "dependencies",
    "devDependencies",
  );

  // Exact versions keep every @storybook/* package on one release.
  const { add, dev } = {
    npm: { add: ["npm", "install", "--save-exact"], dev: "--save-dev" },
    pnpm: {
      add: ["pnpm", "add", "--ignore-workspace-root-check", "--save-exact"],
      dev: "--save-dev",
    },
    yarn: { add: ["yarn", "add", "--exact"], dev: "--dev" },
    bun: { add: ["bun", "add", "--exact"], dev: "--dev" },
  }[packageManager];
  const commands = [
    ...(dependencies.length > 0 ? [[...add, ...dependencies]] : []),
    ...(devDependencies.length > 0 ? [[...add, dev, ...devDependencies]] : []),
  ];
  if (commands.length === 0) return { ok: true };

  if (!run) {
    result.nextSteps.push(
      ...commands.map(
        (command) =>
          `Install packages: ${command.map(quoteArgument).join(" ")}`,
      ),
    );
    return { ok: true };
  }
  for (const [command, ...args] of commands) {
    const output = await run(command!, args, { cwd: appDir, echo: true });
    if (output.exitCode !== 0) {
      return {
        ok: false,
        command: [command, ...args].join(" "),
        output: combinedOutput(output),
      };
    }
  }
  if (!result.updated.includes("package.json")) {
    result.updated.push("package.json");
  }
  if (devDependencies.includes("playwright")) {
    result.nextSteps.push(
      `Run "${formatLocalCommand(appDir, "playwright", "install chromium", packageManager)}" once. Story tests need that browser.`,
    );
  }
  return { ok: true };
}

/** Quotes a range such as ^5.0.0 or a URL, which some shells expand. */
function quoteArgument(argument: string): string {
  return /[\^~*<>|&?;() ]/.test(argument) ? `"${argument}"` : argument;
}

/** Double quotes work in every shell that runs package scripts. */
function quoteScriptPath(path: string): string {
  return `"${path.replace(/["\\$`]/g, "\\$&")}"`;
}

/** Every package that has to have one version with Storybook. */
function storybookPackages({
  hasThemeSwitcher,
  hasStoryTests,
  ownStorybook,
}: {
  hasThemeSwitcher: boolean;
  hasStoryTests: boolean;
  ownStorybook: string | null;
}): string[] {
  const unused = [
    ...(hasThemeSwitcher ? [] : ["@storybook/addon-themes"]),
    ...(hasStoryTests ? [] : ["@storybook/addon-vitest"]),
    ...(ownStorybook === null ? [] : [REACT_VITE]),
  ];
  return [
    ...STORYBOOK_PACKAGES.filter((name) => !unused.includes(name)),
    // Other packages have versions of their own.
    ...(ownStorybook?.startsWith("@storybook/") ? [ownStorybook] : []),
  ];
}

/** `@vitest/browser-playwright` must have the same version as Vitest. */
function vitestPackages(
  appDir: string,
  manifest: Manifest,
  hasStoryTests: boolean,
): WantedPackage[] {
  const declared =
    manifest.devDependencies?.vitest ?? manifest.dependencies?.vitest;
  const version =
    installedVersion(appDir, "vitest") ??
    (semver.validRange(declared)
      ? semver.minVersion(declared!)?.version
      : undefined) ??
    peerDependencies.vitest.split("||").at(-1)!.trim();
  return [
    ...(declared ? [] : [{ name: "vitest", version }]),
    ...(hasStoryTests
      ? [
          { name: "@vitest/browser-playwright", version },
          // A peer of the package above. Yarn does not install peers.
          { name: "playwright" },
        ]
      : []),
  ];
}

function installedVersion(appDir: string, name: string): string | undefined {
  for (let folder = appDir; ; folder = dirname(folder)) {
    const text = readText(join(folder, "node_modules", name, "package.json"));
    if (text !== null) return (JSON.parse(text) as { version: string }).version;
    if (dirname(folder) === folder) return undefined;
  }
}

/** Reports whether package.json already asks for `version` or a newer one. */
function acceptsVersion(declared: string | undefined, version?: string) {
  if (!declared) return false;
  // "workspace:*", "file:../kit.tgz", and "catalog:" are deliberate choices.
  if (!version || !semver.validRange(declared)) return true;
  const wanted = semver.minVersion(version)!;
  return (
    semver.satisfies(wanted, declared) ||
    semver.gte(semver.minVersion(declared)!, wanted)
  );
}

function renderCnPlugin(config: DesignKitConfig): string {
  const content = ["src", ...foldersOutsideSrc(config.paths)].map(
    (folder) => `${folder}/**/*.{ts,tsx,mdx}`,
  );
  return `cn({
  content: ${JSON.stringify(content)},
  css: ${JSON.stringify(config.paths.theme)},
  out: ${JSON.stringify(CN_TABLES)},
})`;
}

const CN_MODULE_SOURCE = `import { createCn } from "cn/engine";

import tables from "./cn-tables";

export const cn = createCn(tables);
`;

/**
 * Points bare `cn` at a local module with tables for the theme. Returns false
 * when the project has its own src/lib/cn.ts, because an alias to a module that
 * imports "cn" would import itself.
 */
async function configureCn(
  files: ProjectFiles,
  config: DesignKitConfig,
  plugin: string,
  packageManager: PackageManager,
  result: CommandResult,
): Promise<boolean> {
  const current = files.read(CN_MODULE);
  if (current !== null && !/["']cn\/engine["']/.test(current)) {
    manualStep(
      result,
      CN_MODULE,
      "The file exists and does not use the generated tables, so init did not configure cn. Replace its content, then run init again.",
      CN_MODULE_SOURCE,
    );
    return false;
  }
  if (current === null) files.write(CN_MODULE, CN_MODULE_SOURCE);

  configureTsconfig(files, result);

  const viteFile =
    findConfigFile(files.appDir, "vite.config") ?? "vite.config.ts";
  const edited = await editSource(viteFile, files.read(viteFile), (source) =>
    addCnToViteConfig(files, viteFile, source, plugin),
  );
  if (edited === null) {
    manualStep(
      result,
      viteFile,
      "Add the cn plugin and alias to the Vite config.",
      `import { resolve } from "node:path";
import { cn } from "cn/vite";

plugins: [
  ${indent(plugin, 2)},
],
resolve: {
  alias: [
    ${CN_ALIAS_ENTRY},
  ],
},`,
    );
  } else {
    files.write(viteFile, edited);
  }

  files.write(
    ".gitignore",
    addLines(files.read(".gitignore") ?? "", [CN_TABLES]),
  );

  const manifest = files.read("package.json")!;
  const parsedManifest = parse(manifest) as Manifest;
  const scriptEdits: [string[], unknown][] = [];
  if (!parsedManifest.scripts?.["cn:build"]) {
    const content = ["src", ...foldersOutsideSrc(config.paths)]
      .map(
        (folder) =>
          `--content ${quoteScriptPath(`${folder}/**/*.{ts,tsx,mdx}`)}`,
      )
      .join(" ");
    scriptEdits.push([
      ["scripts", "cn:build"],
      `cn build ${content} --css ${quoteScriptPath(config.paths.theme)} -o ${quoteScriptPath(CN_TABLES)}`,
    ]);
  }
  const buildScript = parsedManifest.scripts?.build;
  if (
    typeof buildScript === "string" &&
    /\btsc\b/.test(buildScript) &&
    !/\bcn(?::build|\s+build)\b/.test(buildScript)
  ) {
    scriptEdits.push([
      ["scripts", "build"],
      `${packageManager} run cn:build && ${buildScript}`,
    ]);
  }
  if (scriptEdits.length > 0) {
    files.write("package.json", editJson(manifest, scriptEdits));
    if (!parsedManifest.scripts?.build) {
      result.nextSteps.push(
        `Run "${packageManager} run cn:build" before TypeScript in your build script. ${CN_TABLES} is not in git.`,
      );
    }
  }
  return true;
}

const CN_ALIAS_ENTRY = `{ find: /^cn$/, replacement: resolve(import.meta.dirname, "${CN_MODULE}") }`;

function configureTsconfig(files: ProjectFiles, result: CommandResult): void {
  // Vite's template keeps compilerOptions in tsconfig.app.json, and shadcn
  // needs the same paths in both files.
  const candidates = ["tsconfig.json", "tsconfig.app.json"].flatMap((file) => {
    const text = files.read(file);
    if (text === null) return [];
    const errors: ParseError[] = [];
    const value = parse(text, errors, { allowTrailingComma: true }) as {
      extends?: unknown;
      references?: unknown;
      compilerOptions?: { baseUrl?: string; paths?: Record<string, unknown> };
    };
    return errors.length > 0 ? [] : [{ file, text, value }];
  });
  const withPaths = candidates.filter(
    ({ value }) => value.compilerOptions?.paths,
  );
  // A new "paths" key would replace the paths from an extended file.
  const targets =
    withPaths.length > 0
      ? withPaths
      : candidates.filter(({ value }) => !value.extends && !value.references);
  if (targets.length === 0) {
    manualStep(
      result,
      "tsconfig.json",
      'Add the "cn" path to the tsconfig file that declares compilerOptions.paths.',
      `"cn": ["./${CN_MODULE}"]`,
    );
    return;
  }
  for (const { file, text, value } of targets) {
    if (value.compilerOptions?.paths?.cn) continue;
    const base = normalizePath(value.compilerOptions?.baseUrl ?? ".");
    const path = ["compilerOptions", "paths"];
    const edited = editJson(text, [
      [[...path, "cn"], [relativeImport(base, CN_MODULE)]],
    ]);
    // The formatter splits one-item arrays, which Prettier joins again.
    const { offset, length } = findNodeAtLocation(parseTree(edited)!, path)!;
    files.write(
      file,
      edited.slice(0, offset) +
        edited
          .slice(offset, offset + length)
          .replace(/\[\s*("[^"]*")\s*\]/g, "[$1]") +
        edited.slice(offset + length),
    );
  }
}

/** Files at three depths, like the ones that `storybook build` writes. */
const BUILT_STORYBOOK_FILES = [
  "storybook-static/index.js",
  "storybook-static/assets/index.js",
  "storybook-static/sb-addons/docs/manager-bundle.js",
];

/** The search that TypeScript runs on disk. Its types leave this function out. */
type MatchFiles = (
  path: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  useCaseSensitiveFileNames: boolean,
  currentDirectory: string,
  depth: number | undefined,
  getFileSystemEntries: (path: string) => {
    files: string[];
    directories: string[];
  },
  realpath: (path: string) => string,
) => string[];

/**
 * Warns when tsconfig.json includes the JavaScript files of a Storybook build.
 * `tsc` would then report thousands of errors in minified code.
 */
function checkTsconfigFiles(files: ProjectFiles, result: CommandResult): void {
  const file = "tsconfig.json";
  const text = files.read(file);
  if (text === null) return;
  const errors: ParseError[] = [];
  const json: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || typeof json !== "object" || json === null) return;

  // TypeScript reads "extends" and "allowJs", and then searches a file tree that
  // holds only the built files. It does not search for `"files": []`.
  const { ts } = loadTsMorph();
  const { matchFiles } = ts as unknown as { matchFiles?: MatchFiles };
  if (typeof matchFiles !== "function") return;
  const built = BUILT_STORYBOOK_FILES.map((path) =>
    toPosixPath(resolve(files.appDir, path)),
  );
  const listEntries = (folder: string) => {
    const prefix = folder.endsWith("/") ? folder : `${folder}/`;
    const paths = built
      .filter((path) => path.startsWith(prefix))
      .map((path) => path.slice(prefix.length).split("/"));
    const names = (isFile: boolean) => [
      ...new Set(
        paths
          .filter((parts) => (parts.length === 1) === isFile)
          .map(([name]) => name!),
      ),
    ];
    return { files: names(true), directories: names(false) };
  };
  let exclude: readonly string[] = [];
  let hasBuiltFiles = false;
  ts.parseJsonConfigFileContent(
    json,
    {
      ...ts.sys,
      readDirectory: (root, extensions, excludes, includes, depth) => {
        exclude = excludes ?? [];
        const found = matchFiles(
          root,
          extensions,
          excludes,
          includes,
          ts.sys.useCaseSensitiveFileNames,
          files.appDir,
          depth,
          listEntries,
          (path) => path,
        );
        hasBuiltFiles ||= found.length > 0;
        return found;
      },
    },
    files.appDir,
    undefined,
    join(files.appDir, file),
  );
  if (!hasBuiltFiles) return;

  const excluded = exclude.length > 0 ? exclude : ["node_modules"];
  result.diagnostics.push({
    id: "init.tsconfig-storybook-static",
    severity: "warning",
    message:
      "tsconfig.json includes JavaScript files and does not exclude storybook-static. After a Storybook build, tsc also checks the built files.",
    file,
    fix: `"exclude": ${JSON.stringify([...excluded, "storybook-static"])}`,
  });
  result.nextSteps.push(
    'Add "storybook-static" to "exclude" in tsconfig.json, so that tsc does not check the files of a Storybook build.',
  );
}

type Source = TsMorph.SourceFile;
type ObjectLiteral = TsMorph.ObjectLiteralExpression;

function loadTsMorph(): typeof TsMorph {
  // Loaded on first use, because it is slow and --dry-run or a second run may
  // not need it.
  return createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
}

/**
 * Edits a config file through its syntax tree. Returns null when the file is
 * missing or when `edit` returns false for a shape that it does not know.
 */
async function editSource(
  file: string,
  text: string | null,
  edit: (source: Source) => boolean,
): Promise<string | null> {
  if (text === null) return null;
  const tm = loadTsMorph();
  const project = new tm.Project({
    useInMemoryFileSystem: true,
    // Only syntax matters here, and the lib files take long to parse.
    skipLoadingLibFiles: true,
    compilerOptions: { allowJs: true, noLib: true },
    manipulationSettings: {
      indentationText: tm.IndentationText.TwoSpaces,
      useTrailingCommas: true,
      quoteKind: /^import .*'/m.test(text)
        ? tm.QuoteKind.Single
        : tm.QuoteKind.Double,
    },
  });
  const source = project.createSourceFile(basename(file), text);
  if (project.getProgram().getSyntacticDiagnostics(source).length > 0) {
    return null;
  }
  if (!edit(source)) return null;
  const edited = source.getFullText();
  return text.includes("\r\n") ? edited.replace(/\r?\n/g, "\r\n") : edited;
}

/**
 * Returns the literal that a config file exports by default, either directly
 * or as the only argument of `defineConfig`.
 */
function findExportedLiteral(source: Source): TsMorph.Node | undefined {
  const { Node } = loadTsMorph();
  const node = unwrap(
    source
      .getExportAssignment((assignment) => !assignment.isExportEquals())
      ?.getExpression(),
  );
  if (!Node.isCallExpression(node)) return node;
  const args = node.getArguments();
  return node.getExpression().getText() === "defineConfig" && args.length === 1
    ? unwrap(args[0])
    : undefined;
}

/** Removes parentheses, `as`, and `satisfies`. */
function unwrap(node: TsMorph.Node | undefined): TsMorph.Node | undefined {
  const { Node } = loadTsMorph();
  while (
    Node.isParenthesizedExpression(node) ||
    Node.isAsExpression(node) ||
    Node.isSatisfiesExpression(node)
  ) {
    node = node.getExpression();
  }
  return node;
}

/**
 * Follows parentheses, type assertions, and variables to the value they hold.
 * It stops at a name whose value only running the file would show, such as a
 * parameter, an import, or a variable that the file assigns again.
 */
function resolveStatic(
  node: TsMorph.Node | undefined,
): TsMorph.Node | undefined {
  const { Node } = loadTsMorph();
  const seen = new Set<TsMorph.Node>();
  let value = unwrap(node);
  while (Node.isIdentifier(value) && !seen.has(value)) {
    seen.add(value);
    const initializer = findInitializer(value);
    if (!initializer) break;
    value = unwrap(initializer);
  }
  return value;
}

/** Initial value of a variable, from the nearest scope that declares it. */
function findInitializer(
  identifier: TsMorph.Identifier,
): TsMorph.Node | undefined {
  const { Node, SyntaxKind } = loadTsMorph();
  const name = identifier.getText();
  const isName = (node: TsMorph.Node) =>
    Node.isIdentifier(node) && node.getText() === name;
  for (const scope of identifier.getAncestors()) {
    if (
      Node.isParametered(scope) &&
      scope
        .getParameters()
        .some((parameter) =>
          [
            parameter.getNameNode(),
            ...parameter.getNameNode().getDescendants(),
          ].some(isName),
        )
    ) {
      return undefined;
    }
    if (!Node.isBlock(scope) && !Node.isSourceFile(scope)) continue;
    const declaration = scope.getVariableDeclaration(name);
    if (!declaration) continue;
    const isAssigned = scope
      .getDescendantsOfKind(SyntaxKind.BinaryExpression)
      .some(
        (node) =>
          node.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
          isName(node.getLeft()),
      );
    return isAssigned ? undefined : declaration.getInitializer();
  }
  return undefined;
}

/** Key of a property. Null for a spread or a key that is not a literal. */
function propertyKey(
  property: TsMorph.ObjectLiteralElementLike,
): string | null {
  const { Node } = loadTsMorph();
  if (Node.isSpreadAssignment(property)) return null;
  const name = property.getNameNode();
  if (Node.isIdentifier(name)) return name.getText();
  const key = Node.isComputedPropertyName(name)
    ? resolveStatic(name.getExpression())
    : name;
  return Node.isStringLiteral(key) || Node.isNoSubstitutionTemplateLiteral(key)
    ? key.getLiteralText()
    : null;
}

/**
 * "unknown" means that a spread, a computed key, or an accessor may hold the
 * property.
 */
function readProperty(
  object: ObjectLiteral,
  name: string,
): TsMorph.Node | "absent" | "unknown" {
  const { Node } = loadTsMorph();
  let hasUnknownKey = false;
  for (const property of object.getProperties()) {
    const key = propertyKey(property);
    if (key === null) {
      hasUnknownKey = true;
    } else if (key === name) {
      return (
        (Node.isPropertyAssignment(property)
          ? unwrap(property.getInitializer())
          : undefined) ?? "unknown"
      );
    }
  }
  return hasUnknownKey ? "unknown" : "absent";
}

/** Follows property names from the exported literal. */
function findValue(
  source: Source,
  path: readonly string[],
): TsMorph.Node | "absent" | "unknown" {
  const { Node } = loadTsMorph();
  let value: TsMorph.Node | "absent" | "unknown" =
    findExportedLiteral(source) ?? "unknown";
  for (const name of path) {
    if (typeof value === "string") return value;
    if (!Node.isObjectLiteralExpression(value)) return "unknown";
    value = readProperty(value, name);
  }
  return value;
}

/**
 * Adds items to the array or object at `path` and creates missing parents.
 * Returns false when a value has another shape.
 */
function insertItems(
  source: Source,
  path: readonly string[],
  position: "start" | "end",
  items: string[],
  brackets: "[]" | "{}" = "[]",
): boolean {
  const value = findValue(source, path);
  if (value === "absent") {
    const property = `${path.at(-1)}: ${renderItems(items, "", brackets)}`;
    return insertItems(source, path.slice(0, -1), "end", [property], "{}");
  }
  return (
    typeof value !== "string" && insertInto(value, position, items, brackets)
  );
}

/**
 * Adds items to an array or object, each on its own line, and keeps every
 * comment. Returns false for another value. The edit replaces text, because the
 * ts-morph methods change the indentation, so nodes found before the call are no
 * longer valid.
 */
function insertInto(
  value: TsMorph.Node,
  position: "start" | "end",
  items: string[],
  brackets: "[]" | "{}" = "[]",
): boolean {
  const { Node } = loadTsMorph();
  let current: TsMorph.Node[];
  if (brackets === "[]" && Node.isArrayLiteralExpression(value)) {
    current = value.getElements();
  } else if (brackets === "{}" && Node.isObjectLiteralExpression(value)) {
    current = value.getProperties();
  } else {
    return false;
  }

  const indentation = lineIndentation(value);
  const text = value.getText();
  const added = renderItems(items, indentation, brackets)
    .slice(1, -1)
    .trimEnd();
  const last = current.at(-1);
  let replacement: string;
  // A glob such as "src/**/*" in a string is not a comment.
  const hasComment = text
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "")
    .includes("/*");
  if (!text.includes("\n") && !hasComment) {
    const existing = current.map((node) => node.getText());
    replacement = renderItems(
      position === "start" ? [...items, ...existing] : [...existing, ...items],
      indentation,
      brackets,
    );
  } else if (position === "start" || !last) {
    replacement = `${text[0]}${added}${text.slice(1)}`;
  } else {
    const end = last.getEnd() - value.getStart();
    const rest = text.slice(end, -1).trimEnd();
    const hasComma = /^(\s|\/\*[^]*?\*\/|\/\/.*\n)*,/.test(rest);
    replacement = `${text.slice(0, end)}${hasComma ? "" : ","}${rest}${added}\n${indentation}${brackets[1]}`;
  }
  value
    .getSourceFile()
    .replaceText([value.getStart(), value.getEnd()], replacement);
  return true;
}

function renderItems(
  items: string[],
  indentation: string,
  brackets: "[]" | "{}" = "[]",
): string {
  const lines = items.map(
    (item) =>
      `${indentation}  ${item.replaceAll("\n", `\n${indentation}  `)},\n`,
  );
  return `${brackets[0]}\n${lines.join("")}${indentation}${brackets[1]}`;
}

/** Leading whitespace of the line where a node starts. */
function lineIndentation(node: TsMorph.Node): string {
  const text = node.getSourceFile().getFullText();
  const lineStart = text.lastIndexOf("\n", node.getStart() - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** Returns the local name of an import, or null when the name is taken. */
function ensureNamedImport(
  source: Source,
  modules: readonly string[],
  name: string,
): string | null {
  for (const declaration of source.getImportDeclarations()) {
    if (
      declaration.isTypeOnly() ||
      !modules.includes(declaration.getModuleSpecifierValue())
    ) {
      continue;
    }
    for (const named of declaration.getNamedImports()) {
      if (named.getName() === name && !named.isTypeOnly()) {
        return named.getAliasNode()?.getText() ?? name;
      }
    }
  }
  if (source.getLocal(name)) return null;
  source.addImportDeclaration({
    moduleSpecifier: modules[0]!,
    namedImports: [name],
  });
  return name;
}

const PATH_MODULES = ["node:path", "path"];

/** Returns false when a person must edit the file. */
function addCnToViteConfig(
  files: ProjectFiles,
  file: string,
  source: Source,
  plugin: string,
): boolean {
  const { Node } = loadTsMorph();
  const existing = readCnAlias(join(files.appDir, file), source.getFullText());
  if (existing?.shadowed) return false;
  if (existing?.path && !existing.module) {
    // A dry run only plans the module, so it is not on disk.
    const target = normalizePath(toAppPath(files.appDir, existing.path));
    if (!files.exists(target)) return false;
  }
  const hasPlugin = source
    .getImportDeclarations()
    .some((item) => item.getModuleSpecifierValue() === "cn/vite");
  if (
    !hasPlugin &&
    (ensureNamedImport(source, ["cn/vite"], "cn") !== "cn" ||
      !insertItems(source, ["plugins"], "end", [plugin]))
  ) {
    return false;
  }
  if (existing) return true;

  if (ensureNamedImport(source, PATH_MODULES, "resolve") !== "resolve") {
    return false;
  }
  const path = ["resolve", "alias"];
  const alias = findValue(source, path);
  if (typeof alias === "string" || !Node.isObjectLiteralExpression(alias)) {
    return insertItems(source, path, "start", [CN_ALIAS_ENTRY]);
  }

  // Only the array form accepts a regular expression.
  const entries: string[] = [];
  for (const property of alias.getProperties()) {
    if (!Node.isPropertyAssignment(property)) return false;
    const name = property.getNameNode();
    if (!Node.isStringLiteral(name) && !Node.isIdentifier(name)) return false;
    const find = Node.isStringLiteral(name)
      ? name.getText()
      : JSON.stringify(name.getText());
    entries.push(
      `{ find: ${find}, replacement: ${property.getInitializerOrThrow().getText()} }`,
    );
  }
  source.replaceText(
    [alias.getStart(), alias.getEnd()],
    renderItems([CN_ALIAS_ENTRY, ...entries], lineIndentation(alias)),
  );
  return true;
}

/** Import prefixes such as `~`, mapped to folders relative to the app. */
function readAliases(
  appDir: string,
  components: ComponentsConfig | undefined,
): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const specifier of Object.values(components?.aliases ?? {})) {
    const prefix = specifier?.split("/")[0];
    // Node resolves "#" imports through package.json.
    if (!prefix || prefix.startsWith("#") || prefix in aliases) continue;
    const probe = resolveTsconfigAlias(appDir, `${prefix}/design-kit-probe`);
    if (!probe) continue;
    const folder = toAppPath(appDir, dirname(probe));
    if (basename(probe) === "design-kit-probe") aliases[prefix] = folder || ".";
  }
  return aliases;
}

function renderStorybookProject(
  aliases: Record<string, string>,
  cnPlugin: string | null,
): string {
  const entries = Object.entries({
    ...aliases,
    ...(cnPlugin ? { cn: CN_MODULE } : {}),
  }).map(
    ([name, path]) =>
      `    ${/^\w+$/.test(name) ? name : JSON.stringify(name)}: resolve(import.meta.dirname, ${JSON.stringify(path)}),\n`,
  );
  return `createStorybookTestProject({
  rootDir: import.meta.dirname,
${entries.length > 0 ? `  alias: {\n${entries.join("")}  },\n` : ""}${cnPlugin ? `  plugins: [\n    ${indent(cnPlugin, 4)},\n  ],\n` : ""}})`;
}

const VITEST_ENTRY = "@devdogsuga/design-kit/vitest";
const UNIT_PROJECT = `{
  extends: true,
  test: { name: "unit" },
}`;

const UNIT_SCRIPT = "vitest run --project unit";

/** Projects that `test.projects` has whichever way the config file runs. */
interface TestProjects {
  /** A project whose `test.name` is "unit", which `--project unit` needs. */
  hasUnit: boolean;
  /** A call of `createStorybookTestProject`. */
  hasStorybook: boolean;
}

const NO_PROJECTS: TestProjects = { hasUnit: false, hasStorybook: false };

/** The projects of every list together, as `mergeConfig` joins them. */
const joinProjects = (parts: TestProjects[]): TestProjects => ({
  hasUnit: parts.some((part) => part.hasUnit),
  hasStorybook: parts.some((part) => part.hasStorybook),
});

/** The projects that every alternative has. */
const commonProjects = (parts: TestProjects[]): TestProjects =>
  parts.length === 0
    ? NO_PROJECTS
    : {
        hasUnit: parts.every((part) => part.hasUnit),
        hasStorybook: parts.every((part) => part.hasStorybook),
      };

const STORYBOOK_FACTORY = "createStorybookTestProject";

function isStorybookProject(node: TsMorph.Node | undefined): boolean {
  const { Node } = loadTsMorph();
  if (!Node.isCallExpression(node)) return false;
  const callee = node.getExpression().getText();
  return (
    callee === STORYBOOK_FACTORY ||
    node
      .getSourceFile()
      .getImportDeclarations()
      .some(
        (item) =>
          item.getModuleSpecifierValue() === VITEST_ENTRY &&
          item
            .getNamedImports()
            .some(
              (named) =>
                named.getName() === STORYBOOK_FACTORY &&
                named.getAliasNode()?.getText() === callee,
            ),
      )
  );
}

/**
 * Reads `test.projects` from the exported config, through `defineConfig`,
 * `mergeConfig`, functions, variables, and spreads. It only reads, so it accepts
 * more shapes than `findValue`, whose result `init` edits. A project counts only
 * when the syntax tree proves it.
 */
function readTestProjects(source: Source): TestProjects {
  const { Node } = loadTsMorph();
  type Path = readonly TsMorph.Node[];

  /** The last property with this key wins, as at run time. */
  const readKey = (
    node: TsMorph.Node | undefined,
    key: string,
    path: Path = [],
  ): TsMorph.Node | "absent" | "unknown" => {
    const object = resolveStatic(node);
    if (!Node.isObjectLiteralExpression(object) || path.includes(object)) {
      return "unknown";
    }
    for (const property of object.getProperties().reverse()) {
      if (Node.isSpreadAssignment(property)) {
        const value = readKey(property.getExpression(), key, [...path, object]);
        if (value !== "absent") return value;
        continue;
      }
      const name = propertyKey(property);
      if (name === null) return "unknown";
      if (name !== key) continue;
      if (Node.isPropertyAssignment(property)) {
        return property.getInitializer() ?? "unknown";
      }
      return Node.isShorthandPropertyAssignment(property)
        ? property.getNameNode()
        : "unknown";
    }
    return "absent";
  };
  const readPath = (
    node: TsMorph.Node | undefined,
    ...keys: string[]
  ): TsMorph.Node | undefined => {
    let value = node;
    for (const key of keys) {
      const next = readKey(value, key);
      if (typeof next === "string") return undefined;
      value = next;
    }
    return resolveStatic(value);
  };

  const isUnit = (node: TsMorph.Node | undefined): boolean => {
    const project = resolveStatic(node);
    const config =
      Node.isCallExpression(project) &&
      project.getExpression().getText() === "defineProject"
        ? project.getArguments()[0]
        : project;
    const name = readPath(config, "test", "name");
    // Vitest also accepts { label: "unit", color: "green" }.
    const label = Node.isObjectLiteralExpression(name)
      ? readPath(name, "label")
      : name;
    return (
      (Node.isStringLiteral(label) ||
        Node.isNoSubstitutionTemplateLiteral(label)) &&
      label.getLiteralText() === "unit"
    );
  };

  const readList = (
    node: TsMorph.Node | undefined,
    path: Path = [],
  ): TestProjects => {
    const list = resolveStatic(node);
    if (!list || path.includes(list)) return NO_PROJECTS;
    const next = [...path, list];
    if (Node.isConditionalExpression(list)) {
      return commonProjects([
        readList(list.getWhenTrue(), next),
        readList(list.getWhenFalse(), next),
      ]);
    }
    if (!Node.isArrayLiteralExpression(list)) return NO_PROJECTS;
    return joinProjects(
      list.getElements().map((element) =>
        Node.isSpreadElement(element)
          ? readList(element.getExpression(), next)
          : {
              hasUnit: isUnit(element),
              hasStorybook: isStorybookProject(resolveStatic(element)),
            },
      ),
    );
  };

  const readConfig = (
    node: TsMorph.Node | undefined,
    path: Path = [],
  ): TestProjects => {
    const config = resolveStatic(node);
    if (!config || path.includes(config)) return NO_PROJECTS;
    const next = [...path, config];
    if (Node.isObjectLiteralExpression(config)) {
      return readList(readPath(config, "test", "projects"));
    }
    if (Node.isConditionalExpression(config)) {
      return commonProjects([
        readConfig(config.getWhenTrue(), next),
        readConfig(config.getWhenFalse(), next),
      ]);
    }
    if (Node.isCallExpression(config)) {
      const callee = config.getExpression().getText();
      const args = config.getArguments();
      if (callee === "defineConfig") return readConfig(args[0], next);
      return callee === "mergeConfig"
        ? joinProjects(args.map((argument) => readConfig(argument, next)))
        : NO_PROJECTS;
    }
    if (Node.isArrowFunction(config) || Node.isFunctionExpression(config)) {
      const body = config.getBody();
      return Node.isBlock(body)
        ? commonProjects(
            returnedValues(body).map((value) => readConfig(value, next)),
          )
        : readConfig(body, next);
    }
    return NO_PROJECTS;
  };

  return readConfig(findExportedExpression(source));
}

/** Values that a function body returns, without those of nested functions. */
function returnedValues(body: TsMorph.Node): (TsMorph.Node | undefined)[] {
  const { Node } = loadTsMorph();
  return body.forEachChildAsArray().flatMap((child) => {
    if (Node.isReturnStatement(child)) return [child.getExpression()];
    return Node.isFunctionLikeDeclaration(child) ||
      Node.isFunctionExpression(child) ||
      Node.isArrowFunction(child) ||
      Node.isClassExpression(child)
      ? []
      : returnedValues(child);
  });
}

/** The value of `export default` or `module.exports`. */
function findExportedExpression(source: Source): TsMorph.Node | undefined {
  const { Node } = loadTsMorph();
  const exported = source
    .getExportAssignment((assignment) => !assignment.isExportEquals())
    ?.getExpression();
  if (exported) return exported;
  for (const statement of source.getStatements()) {
    if (!Node.isExpressionStatement(statement)) continue;
    const expression = statement.getExpression();
    if (
      Node.isBinaryExpression(expression) &&
      expression.getOperatorToken().getText() === "=" &&
      expression.getLeft().getText() === "module.exports"
    ) {
      return expression.getRight();
    }
  }
  return undefined;
}

/**
 * Looks for Vitest options in a Vite or Vitest config, and for the two projects
 * that `init` asks for.
 */
async function readTestOptions(
  file: string,
  text: string,
): Promise<{ hasTest: boolean; hasProjects: boolean }> {
  // For a file with a syntax error, only the text can tell.
  const options = {
    hasTest: /\btest["'`]?\]?\s*:|\bget\s+\[?["'`]?test\b/.test(text),
    hasProjects: false,
  };
  await editSource(file, text, (source) => {
    const { Node } = loadTsMorph();
    const test = findValue(source, ["test"]);
    // Vitest ignores the Vite config when vitest.config.ts exists. If the shape
    // is unknown, assume that any option named "test" belongs to Vitest. Only a
    // pattern, as in a list of chunk groups, cannot.
    options.hasTest =
      test === "unknown"
        ? source
            .getDescendants()
            .some(
              (node) =>
                (Node.isShorthandPropertyAssignment(node) ||
                  Node.isGetAccessorDeclaration(node) ||
                  (Node.isPropertyAssignment(node) &&
                    !Node.isRegularExpressionLiteral(node.getInitializer()))) &&
                propertyKey(node) === "test",
            )
        : test !== "absent";
    const { hasUnit, hasStorybook } = readTestProjects(source);
    options.hasProjects = hasUnit && hasStorybook;
    return true;
  });
  return options;
}

/** Adds `--project unit` to a Vitest script. Null when there is nothing to add. */
function scopeTestScript(script: string | undefined): string | null {
  if (!script || script.includes("--project")) return null;
  const scoped = script.replace(
    /(^|[\s;&|])vitest(?=\s|$)(\s+(run|watch|dev)(?=\s|$))?/,
    "$& --project unit",
  );
  return scoped === script ? null : scoped;
}

/**
 * Returns true when the config has a project named "unit". Otherwise a person
 * must edit the file, and the `test` script stays as it is, because
 * `--project unit` fails until that project exists.
 */
async function configureVitest(
  files: ProjectFiles,
  aliases: Record<string, string>,
  cnPlugin: string | null,
  result: CommandResult,
): Promise<boolean> {
  const project = renderStorybookProject(aliases, cnPlugin);
  const { test } =
    (parse(files.read("package.json")!) as Manifest).scripts ?? {};
  const askFor = (edit: string) => {
    result.nextSteps.push(edit);
    if (test === undefined)
      result.nextSteps.push(
        `After that edit, add the script "test": "${UNIT_SCRIPT}" to package.json.`,
      );
    const scoped = scopeTestScript(test);
    if (scoped === null) return;
    result.nextSteps.push(
      `After that edit, change the "test" script in package.json from "${test}" to "${scoped}". Without --project unit, the script also starts the story tests, which fail in CI without Chromium.`,
    );
  };
  const isDone = async (file: string) => {
    const text = files.read(file);
    return (
      text !== null &&
      (cnPlugin === null || text.includes("cn/vite")) &&
      (await readTestOptions(file, text)).hasProjects
    );
  };
  const manual = (file: string, hasInlineTest = false) => {
    askFor(
      `Add the unit and storybook projects to test.projects in ${file}${hasInlineTest ? ", or move its test block to vitest.config.ts and run init again" : ""}.`,
    );
    manualStep(
      result,
      file,
      hasInlineTest
        ? "The Vitest options are in the test block of this Vite config, which init does not edit. Add the unit and storybook projects to test.projects, or move the block to vitest.config.ts."
        : "Add the Storybook test project to test.projects. Keep unit tests in a project named unit.",
      `import { createStorybookTestProject } from "${VITEST_ENTRY}";

test: {
  projects: [
    ${indent(UNIT_PROJECT, 4)},
    ${indent(project, 4)},
  ],
},`,
    );
    return false;
  };

  const { appDir } = files;
  let file = findConfigFile(appDir, "vitest.config");
  if (file === null) {
    const viteFile = findConfigFile(appDir, "vite.config");
    const text = viteFile && files.read(viteFile);
    if (viteFile && text && (await readTestOptions(viteFile, text)).hasTest) {
      return (await isDone(viteFile)) || manual(viteFile, true);
    }
    file = "vitest.config.ts";
  }

  let hasUnitProject = false;
  const edited = await editSource(
    file,
    files.read(file) ?? renderVitestConfig(aliases),
    (source) => {
      // Vitest does not read vite.config.ts when this file exists.
      if (cnPlugin && !addCnToViteConfig(files, file, source, cnPlugin)) {
        return false;
      }

      const path = ["test", "projects"];
      const projects = findValue(source, path);
      const { hasUnit, hasStorybook } = readTestProjects(source);
      hasUnitProject = projects === "absent" || hasUnit;
      // A call under a condition does not count as a project that always runs,
      // but a second call would give two projects one name.
      if (
        hasStorybook ||
        (typeof projects !== "string" &&
          projects.getDescendants().some(isStorybookProject))
      ) {
        return true;
      }

      if (
        ensureNamedImport(source, [VITEST_ENTRY], STORYBOOK_FACTORY) !==
          STORYBOOK_FACTORY ||
        (project.includes("resolve(") &&
          ensureNamedImport(source, PATH_MODULES, "resolve") !== "resolve") ||
        (cnPlugin && ensureNamedImport(source, ["cn/vite"], "cn") !== "cn")
      ) {
        return false;
      }
      return insertItems(source, path, "end", [
        ...(projects === "absent" ? [UNIT_PROJECT] : []),
        project,
      ]);
    },
  );
  if (edited === null) return (await isDone(file)) || manual(file);
  files.write(file, edited);
  if (!hasUnitProject) {
    askFor(`Name the unit test project "unit" in ${file}.`);
    manualStep(
      result,
      file,
      "Name the unit test project unit, then pass --project unit in the test script. Otherwise every unit run starts Chromium.",
      UNIT_PROJECT,
    );
  }
  return hasUnitProject;
}

/** Says when the project named "unit" does not run the test of Design-Kit. */
async function checkTestInclude(
  files: ProjectFiles,
  foundations: string,
  result: CommandResult,
): Promise<void> {
  const name = posix.join(normalizePath(foundations), "design-kit.test");
  const test = findConfigFile(files.appDir, name) ?? `${name}.ts`;
  const file =
    findConfigFile(files.appDir, "vitest.config") ??
    (files.read("vitest.config.ts") === null
      ? findConfigFile(files.appDir, "vite.config")
      : "vitest.config.ts");
  const text = file && files.read(file);
  if (!file || !text) return;
  await editSource(file, text, (source) => {
    const patterns = readUnitPatterns(source);
    if (
      patterns !== null &&
      patterns.length > 0 &&
      !picomatch(patterns, { dot: true })(test)
    )
      result.nextSteps.push(
        `Add "${test}" to the include of the unit tests in ${file}. No pattern there matches it, so the contrast test does not run.`,
      );
    return true;
  });
}

/**
 * The `include` of the project named "unit". Empty for the default of Vitest,
 * which has each test file. Null when only running the config shows it.
 */
function readUnitPatterns(source: Source): string[] | null {
  const { Node } = loadTsMorph();
  const readPatterns = (test: TsMorph.Node | string): string[] | null => {
    if (test === "absent") return [];
    if (typeof test === "string" || !Node.isObjectLiteralExpression(test))
      return null;
    const include = readProperty(test, "include");
    if (include === "absent") return [];
    const list =
      typeof include === "string" ? undefined : resolveStatic(include);
    if (!Node.isArrayLiteralExpression(list)) return null;
    const patterns = list
      .getElements()
      .flatMap((item) =>
        Node.isStringLiteral(item) || Node.isNoSubstitutionTemplateLiteral(item)
          ? [item.getLiteralValue().replace(/^\.\//, "")]
          : [],
      );
    return patterns.length === list.getElements().length ? patterns : null;
  };

  const shared = readPatterns(findValue(source, ["test"]));
  const projects = findValue(source, ["test", "projects"]);
  if (projects === "absent" || shared === null) return shared;
  const list =
    typeof projects === "string" ? undefined : resolveStatic(projects);
  if (!Node.isArrayLiteralExpression(list)) return null;
  for (const item of list.getElements()) {
    const project = resolveStatic(item);
    if (!Node.isObjectLiteralExpression(project)) continue;
    const test = readProperty(project, "test");
    if (typeof test === "string" || !Node.isObjectLiteralExpression(test))
      continue;
    const name = readProperty(test, "name");
    if (typeof name === "string" || !/^["'`]unit["'`]$/.test(name.getText()))
      continue;
    const own = readPatterns(test);
    const base = readProperty(project, "extends");
    if (own === null || base === "unknown") return null;
    if (
      base === "absent" ||
      (typeof base !== "string" && base.getText() === "false")
    )
      return own;
    // Vitest joins both lists for `extends: true`. A path names another file.
    return typeof base !== "string" && base.getText() === "true"
      ? [...shared, ...own]
      : null;
  }
  return null;
}

function renderVitestConfig(aliases: Record<string, string>): string {
  const entries = Object.entries(aliases).map(
    ([find, folder]) =>
      `{ find: ${JSON.stringify(find)}, replacement: resolve(import.meta.dirname, ${JSON.stringify(folder)}) }`,
  );
  const hasAlias = entries.length > 0;
  return `${hasAlias ? 'import { resolve } from "node:path";\n' : ""}import { defineConfig } from "vitest/config";

export default defineConfig({${hasAlias ? `\n  resolve: {\n    alias: ${renderItems(entries, "    ")},\n  },\n` : ""}});
`;
}

function configurePackageJson(
  files: ProjectFiles,
  {
    hasUnitProject,
    hasStoryTests,
    addPrepare,
  }: { hasUnitProject: boolean; hasStoryTests: boolean; addPrepare: boolean },
): void {
  const text = files.read("package.json")!;
  const { scripts = {}, imports = {} } = parse(text) as Manifest;
  const edits: JsonEdit[] = [];
  const setDefault = (path: string[], current: unknown, value: string) => {
    if (current === undefined) edits.push([path, value]);
  };

  const preview =
    findConfigFile(files.appDir, ".storybook/preview") ??
    ".storybook/preview.ts";
  const specifier = "#.storybook/preview";
  setDefault(["imports", specifier], imports[specifier], `./${preview}`);
  const wantedScripts: [name: string, command: string][] = [
    ["storybook", "storybook dev -p 6006"],
    ["build-storybook", "storybook build"],
    ["review", "design-kit review"],
  ];
  if (hasUnitProject) wantedScripts.push(["test", UNIT_SCRIPT]);
  if (hasStoryTests)
    wantedScripts.splice(2, 0, [
      "test:stories",
      "vitest run --project storybook --passWithNoTests",
    ]);
  for (const [name, command] of wantedScripts) {
    setDefault(["scripts", name], scripts[name], command);
  }

  const onPrepare = "design-kit update --on-prepare";
  if (addPrepare && !scripts.prepare?.includes("design-kit update")) {
    const prepare = scripts.prepare?.trim();
    edits.push([
      ["scripts", "prepare"],
      prepare ? `${prepare} && ${onPrepare}` : onPrepare,
    ]);
  }
  const scoped = hasUnitProject ? scopeTestScript(scripts.test) : null;
  if (scoped !== null) edits.push([["scripts", "test"], scoped]);
  files.write("package.json", editJson(text, edits));
}

/** Reports whether an active `no-restricted-imports` rule rejects "cn". */
async function restrictsCn(file: string, text: string): Promise<boolean> {
  if (!text.includes("no-restricted-imports")) return false;
  let found = false;
  await editSource(file, text, (source) => {
    const { Node } = loadTsMorph();
    const literalText = (node: TsMorph.Node | undefined) =>
      Node.isStringLiteral(node) ||
      Node.isNoSubstitutionTemplateLiteral(node) ||
      Node.isNumericLiteral(node)
        ? String(node.getLiteralValue())
        : undefined;

    /** `key` is the name of the option that holds the value. */
    const namesCn = (
      node: TsMorph.Node | undefined,
      key: string,
      path: readonly TsMorph.Node[] = [],
    ): boolean => {
      const value = resolveStatic(node);
      if (!value || path.includes(value)) return false;
      const next = [...path, value];
      const name = literalText(value);
      if (name !== undefined) {
        return key === "regex" ? matchesCn(name, "iu") : name === "cn";
      }
      if (!Node.isObjectLiteralExpression(value)) {
        return value
          .forEachChildAsArray()
          .some((child) => namesCn(child, key, next));
      }
      return value.getProperties().some((property) => {
        if (Node.isSpreadAssignment(property)) {
          return namesCn(property.getExpression(), key, next);
        }
        const option = propertyKey(property);
        // { name: "~/lib/utils", importNames: ["cn"] } allows the cn package.
        if (
          option === null ||
          !/^(name|paths|patterns|group|regex)$/.test(option)
        ) {
          return false;
        }
        const content = Node.isPropertyAssignment(property)
          ? property.getInitializer()
          : Node.isShorthandPropertyAssignment(property)
            ? property.getNameNode()
            : undefined;
        const pattern = literalText(resolveStatic(content));
        if (option !== "regex" || pattern === undefined) {
          return namesCn(content, option, next);
        }
        const caseSensitive = readProperty(value, "caseSensitive");
        return matchesCn(
          pattern,
          typeof caseSensitive !== "string" &&
            resolveStatic(caseSensitive)?.getText() === "true"
            ? "u"
            : "iu",
        );
      });
    };

    /** The first item of the rule, through spreads of other arrays. */
    const readSeverity = (
      node: TsMorph.Node | undefined,
      path: readonly TsMorph.Node[] = [],
    ): string | undefined => {
      const value = resolveStatic(node);
      if (!value || path.includes(value)) return undefined;
      if (!Node.isArrayLiteralExpression(value)) return literalText(value);
      const [first] = value.getElements();
      return readSeverity(
        Node.isSpreadElement(first) ? first.getExpression() : first,
        [...path, value],
      );
    };

    found = source.getDescendants().some((node) => {
      if (
        !Node.isPropertyAssignment(node) ||
        !/^(@typescript-eslint\/)?no-restricted-imports$/.test(
          propertyKey(node) ?? "",
        )
      ) {
        return false;
      }
      const severity = readSeverity(node.getInitializer());
      return (
        severity !== "off" &&
        severity !== "0" &&
        namesCn(node.getInitializer(), "paths")
      );
    });
    return true;
  });
  return found;
}

/** ESLint compiles the `regex` option with the same flags. */
function matchesCn(pattern: string, flags: string): boolean {
  try {
    return new RegExp(pattern, flags).test("cn");
  } catch {
    return false;
  }
}

/** Reports whether a call combines flat configs, such as `defineConfig()`. */
function isConfigCall(
  node: TsMorph.Node | undefined,
): node is TsMorph.CallExpression {
  const { Node } = loadTsMorph();
  return (
    Node.isCallExpression(node) &&
    // `tseslint.config()` is the older name of `defineConfig()`.
    /^(defineConfig|[\w$]+\.(config|defineConfig))$/.test(
      node.getExpression().getText(),
    )
  );
}

/** The array that a flat config exports, or the call that gets its items. */
function findFlatConfig(source: Source): TsMorph.Node | undefined {
  const { Node } = loadTsMorph();
  const exported = resolveStatic(
    source
      .getExportAssignment((assignment) => !assignment.isExportEquals())
      ?.getExpression(),
  );
  if (!isConfigCall(exported)) return exported;
  const args = exported.getArguments();
  const only = args.length === 1 ? resolveStatic(args[0]) : undefined;
  return Node.isArrayLiteralExpression(only) ? only : exported;
}

/** Items of an array or a config call, through spreads and nested arrays. */
function listItems(
  node: TsMorph.Node | undefined,
  path: readonly TsMorph.Node[] = [],
): TsMorph.Node[] {
  const { Node } = loadTsMorph();
  const value = resolveStatic(
    Node.isSpreadElement(node) ? node.getExpression() : node,
  );
  if (!value || path.includes(value)) return [];
  const items = Node.isArrayLiteralExpression(value)
    ? value.getElements()
    : isConfigCall(value)
      ? value.getArguments()
      : null;
  return items
    ? items.flatMap((item) => listItems(item, [...path, value]))
    : [value];
}

/**
 * The pattern lists that ESLint applies to every config, in order. Those are
 * `globalIgnores()` and an object with no key except `ignores` and `name`. Any
 * other key limits `ignores` to that one object.
 */
function findGlobalIgnores(source: Source): TsMorph.Node[] {
  const { Node } = loadTsMorph();
  const names = new Set(["globalIgnores"]);
  for (const declaration of source.getImportDeclarations()) {
    if (declaration.getModuleSpecifierValue() !== "eslint/config") continue;
    for (const named of declaration.getNamedImports()) {
      const alias = named.getAliasNode()?.getText();
      if (alias && named.getName() === "globalIgnores") names.add(alias);
    }
  }
  return listItems(findFlatConfig(source)).flatMap((item) => {
    if (Node.isCallExpression(item)) {
      const callee = item.getExpression().getText().split(".").at(-1)!;
      return names.has(callee) ? item.getArguments().slice(0, 1) : [];
    }
    if (!Node.isObjectLiteralExpression(item)) return [];
    const keys = item.getProperties().map(propertyKey);
    if (!keys.every((key) => key === "ignores" || key === "name")) return [];
    const property = item.getProperty("ignores");
    return Node.isPropertyAssignment(property)
      ? [property.getInitializerOrThrow()]
      : Node.isShorthandPropertyAssignment(property)
        ? [property.getNameNode()]
        : [];
  });
}

/** Reports whether ESLint ignores a file. The last pattern that matches wins. */
function isGloballyIgnored(lists: TsMorph.Node[], file: string): boolean {
  const { Node } = loadTsMorph();
  // A pattern that matches a folder covers every file in it.
  const parts = file.split("/");
  const paths = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  let isIgnored = false;
  for (const item of lists.flatMap((list) => listItems(list))) {
    if (
      !Node.isStringLiteral(item) &&
      !Node.isNoSubstitutionTemplateLiteral(item)
    ) {
      continue;
    }
    const [, negation, pattern] = /^(!?)([^]*)$/.exec(item.getLiteralText())!;
    const glob = posix.normalize(pattern!).replace(/\/$/, "");
    const isMatch = picomatch(glob, { dot: true });
    if (paths.some((path) => isMatch(path))) isIgnored = !negation;
  }
  return isIgnored;
}

/** The paths that the flat config does not ignore for every config. */
function missingIgnores(source: Source, paths: readonly string[]): string[] {
  const lists = findGlobalIgnores(source);
  return paths.filter((path) => {
    const files = path.endsWith("/**")
      ? ["index.js", "assets/index.js"].map((file) => path.slice(0, -2) + file)
      : [path];
    return !files.every((file) => isGloballyIgnored(lists, file));
  });
}

/**
 * Adds global ignores to a flat config. Returns false when a person must edit
 * the file.
 */
function addIgnores(source: Source, paths: string[]): boolean {
  const { Node } = loadTsMorph();
  const config = findFlatConfig(source);
  if (config && insertInto(config, "end", [renderIgnores(paths)])) return true;
  if (!isConfigCall(config)) return false;

  // Such as defineConfig(globalIgnores(["dist"]), ...designKit()).
  const last = findGlobalIgnores(source)
    .map(resolveStatic)
    .filter((node) => Node.isArrayLiteralExpression(node))
    .findLast((list) => list.getElements().length > 0)
    ?.getElements()
    .at(-1);
  if (last) {
    insertAfter(
      last,
      paths.map((path) => JSON.stringify(path)),
    );
    return true;
  }
  const argument = config.getArguments().at(-1);
  if (!argument) return false;
  insertAfter(argument, [renderIgnores(paths)]);
  return true;
}

/** Adds items to a list after its last one, on new lines if that one has its own. */
function insertAfter(last: TsMorph.Node, items: string[]): void {
  const source = last.getSourceFile();
  const indentation = lineIndentation(last);
  const lineStart =
    source.getFullText().lastIndexOf("\n", last.getStart() - 1) + 1;
  const separator =
    lineStart + indentation.length === last.getStart()
      ? `,\n${indentation}`
      : ", ";
  source.insertText(
    last.getEnd(),
    items.map((item) => separator + item).join(""),
  );
}

function renderIgnores(paths: readonly string[]): string {
  return `{ ignores: [${paths.map((path) => JSON.stringify(path)).join(", ")}] }`;
}

/**
 * `usesCnPackage` is false for a project with its own cn helper. Its components
 * do not import "cn", so a rule that rejects "cn" is not a problem.
 */
async function configureEslint(
  files: ProjectFiles,
  ignoreCnTables: boolean,
  usesCnPackage: boolean,
  result: CommandResult,
): Promise<void> {
  const entry = "@devdogsuga/design-kit/eslint";
  const file =
    findConfigFile(files.appDir, "eslint.config") ?? "eslint.config.mjs";
  const text = files.read(file);
  if (usesCnPackage && text !== null && (await restrictsCn(file, text))) {
    result.diagnostics.push({
      id: "init.cn-import-restricted",
      severity: "warning",
      message:
        'The no-restricted-imports rule rejects an import of "cn". shadcn components have that import, so new drafts fail lint.',
      file,
      fix: 'Remove "cn" from the rule once the project uses the cn setup of Design-Kit.',
    });
  }
  // ESLint throws when two configs register one plugin as different objects.
  const hasStorybook = text?.includes("eslint-plugin-storybook") ?? false;
  const preset = `...designKit({ rootDir: import.meta.dirname${hasStorybook ? ", storybook: false" : ""} })`;
  const generated = [
    "storybook-static/**",
    ...(ignoreCnTables ? [CN_TABLES] : []),
  ];

  let hasPreset = false;
  let missing = generated;
  const edited = await editSource(file, text, (source) => {
    hasPreset = source
      .getImportDeclarations()
      .some((item) => item.getModuleSpecifierValue() === entry);
    missing = missingIgnores(source, generated);
    if (hasPreset) return missing.length === 0 || addIgnores(source, missing);
    if (source.getLocal("designKit")) return false;
    source.addImportDeclaration({
      moduleSpecifier: entry,
      defaultImport: "designKit",
    });
    return insertItems(source, [], "end", [
      ...(missing.length > 0 ? [renderIgnores(missing)] : []),
      preset,
    ]);
  });
  if (edited !== null) {
    files.write(file, edited);
    return;
  }
  if (hasPreset) {
    manualStep(
      result,
      file,
      "Ignore the files of a Storybook build in an object that has no other key. Otherwise ESLint checks storybook-static.",
      renderIgnores(missing),
    );
    return;
  }
  manualStep(
    result,
    file,
    text === null
      ? "The project has no ESLint flat config. Create one that contains the preset and ignores storybook-static."
      : "Add the preset to the exported config array, and ignore the files of a Storybook build in storybook-static.",
    `import designKit from "${entry}";

export default [
  ${renderIgnores(generated)},
  ${preset},
];`,
  );
}

function writeDesignFiles(
  files: ProjectFiles,
  config: DesignKitConfig,
  result: CommandResult,
): void {
  const { foundations, theme } = config.paths;
  const createOnce = (path: string, content: string) => {
    const current = files.read(path);
    if (current === null) files.write(path, content);
    else if (current !== content) {
      result.skipped.push({ path, reason: "modified" });
    }
  };

  // A project may split Foundations.mdx into pages with separate statuses.
  const folder = join(files.appDir, foundations);
  const hasPages =
    existsSync(folder) &&
    readdirSync(folder).some((name) => /^Foundations\..+\.mdx$/.test(name));
  if (!hasPages) {
    createOnce(
      posix.join(foundations, "Foundations.mdx"),
      renderFoundations(files.appDir, foundations, theme),
    );
  }
  createOnce(
    posix.join(foundations, "contrast.ts"),
    renderContrast(readThemeCss(files, theme)),
  );
}

/**
 * The theme file and the files that it imports, in cascade order. Null when the
 * theme file does not exist, as in a dry run before shadcn init.
 */
function readThemeCss(files: ProjectFiles, theme: string): string[] | null {
  const css = files.read(theme);
  if (css === null) return null;
  // A dry run may plan the file without writing it.
  if (!existsSync(join(files.appDir, theme))) return [css];
  return readThemeCssFiles([theme], files.appDir);
}

/**
 * A theme in one file keeps the template as it was. A theme that imports other
 * CSS files gets one `?raw` import for each file, in cascade order, and passes
 * all of them to the blocks.
 */
function renderFoundations(
  appDir: string,
  foundations: string,
  theme: string,
): string {
  const template =
    otherFramework(appDir) === null
      ? readTemplate("Foundations.mdx")
      : replaceOnce(
          readTemplate("Foundations.mdx"),
          '"@devdogsuga/design-kit/storybook"',
          '"@devdogsuga/design-kit/storybook/blocks"',
        );
  const entries = existsSync(join(appDir, theme))
    ? resolveThemeCssEntries([theme], appDir)
    : [];
  if (entries.length <= 1) {
    return replaceOnce(
      template,
      "../styles/app.css?raw",
      `${relativeImport(foundations, theme)}?raw`,
    );
  }
  // A file that the cascade applies twice gets one import and two entries.
  const mdxFile = join(appDir, foundations, "Foundations.mdx");
  const nameByFile = new Map<string, string>();
  const imports: string[] = [];
  const names = entries.map(({ path, packageSpecifier }) => {
    const file = canonicalPath(path);
    let name = nameByFile.get(file);
    if (name === undefined) {
      name = `themeCss${nameByFile.size}`;
      nameByFile.set(file, name);
      const specifier = foundationsSpecifier(
        mdxFile,
        foundations,
        toAppPath(appDir, path),
        file,
        packageSpecifier,
      );
      imports.push(
        `import ${name} from ${JSON.stringify(`${specifier}?raw`)};\n`,
      );
    }
    return name;
  });
  // MDX runs only import and export statements, so the array needs `export`.
  return replaceOnce(
    template,
    'import css from "../styles/app.css?raw";\nimport { contrastPairs, disallowedPairs } from "./contrast";\n',
    `${imports.join("")}import { contrastPairs, disallowedPairs } from "./contrast";\n\nexport const css = [${names.join(", ")}];\n`,
  );
}

/**
 * The import path of a theme file in Foundations.mdx. A package path works only
 * when it finds the same file from Foundations.mdx, so a package that only an
 * imported package installs gets a relative path.
 */
function foundationsSpecifier(
  mdxFile: string,
  foundations: string,
  appPath: string,
  canonicalFile: string,
  packageSpecifier: string | null,
): string {
  if (packageSpecifier !== null) {
    const found = resolvePackageCss(mdxFile, packageSpecifier);
    if (found !== null && canonicalPath(found) === canonicalFile) {
      return packageSpecifier;
    }
  }
  return relativeImport(foundations, appPath);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * `init` keeps an existing contrast.ts. Warns when that file lacks a name that
 * design-kit.test.ts imports, because the type check and the test then fail.
 */
async function checkContrastExports(
  files: ProjectFiles,
  config: DesignKitConfig,
  result: CommandResult,
): Promise<void> {
  const { foundations } = config.paths;
  const file = posix.join(foundations, "contrast.ts");
  const exported = readExports(
    files.appDir,
    join(files.appDir, file),
    files.read(file) ?? "",
  );
  if (exported === null) return;
  // Someone may have edited the test to import other names.
  const used = await readContrastImports(
    files,
    posix.join(foundations, "design-kit.test.ts"),
    file,
  );
  const missing = ["contrastPairs", "disallowedPairs"].filter(
    (name) => used.has(name) && !exported.has(name),
  );
  if (missing.length === 0) return;

  const names = missing.join(" and ");
  result.diagnostics.push({
    id: "init.contrast-exports-missing",
    severity: "warning",
    message: `The file existed before init, so init did not change it. It does not export ${names}. design-kit.test.ts expects contrastPairs and disallowedPairs, so the type check and that test fail.`,
    file,
    fix: `import type { ContrastPair, DisallowedPair } from "${VITEST_ENTRY}";

${missing
  .map((name) =>
    name === "contrastPairs"
      ? 'export const contrastPairs: ContrastPair[] = [\n  { foreground: "foreground", background: "background", use: "Page text" },\n];'
      : "export const disallowedPairs: DisallowedPair[] = [];",
  )
  .join("\n")}`,
  });
  result.nextSteps.push(
    `Export ${names} from ${file}. design-kit.test.ts imports contrastPairs and disallowedPairs from it.`,
  );
}

/**
 * Names that the test file takes from contrast.ts. For
 * `import { pairs as contrastPairs }` that is `pairs`, because only the name
 * before `as` must exist in contrast.ts.
 */
async function readContrastImports(
  files: ProjectFiles,
  testFile: string,
  contrastFile: string,
): Promise<Set<string>> {
  const { appDir } = files;
  const target = withoutScriptExtension(join(appDir, contrastFile));
  const isContrast = (specifier: string) => {
    const path = specifier.startsWith(".")
      ? resolve(appDir, dirname(testFile), specifier)
      : resolveTsconfigAlias(appDir, specifier);
    return path !== null && withoutScriptExtension(path) === target;
  };
  const names = new Set<string>();
  await editSource(testFile, files.read(testFile), (source) => {
    const { Node } = loadTsMorph();
    for (const declaration of source.getImportDeclarations()) {
      if (
        declaration.isTypeOnly() ||
        !isContrast(declaration.getModuleSpecifierValue())
      ) {
        continue;
      }
      for (const named of declaration.getNamedImports()) {
        if (!named.isTypeOnly()) names.add(named.getName());
      }
      const namespace = declaration.getNamespaceImport()?.getText();
      if (namespace === undefined) continue;
      for (const node of source.getDescendants()) {
        if (
          Node.isPropertyAccessExpression(node) &&
          node.getExpression().getText() === namespace
        ) {
          names.add(node.getName());
        }
      }
    }
    return true;
  });
  return names;
}

/**
 * Names that a module exports, including through `export * from`. Null when one
 * of those modules is a package or a missing file, because it may export more.
 */
function readExports(
  appDir: string,
  file: string,
  text: string,
  seen = new Set<string>(),
): Set<string> | null {
  seen.add(file);
  const { names, stars } = moduleExports(text, file);
  const exported = new Set(names);
  for (const specifier of stars) {
    const path = specifier.startsWith(".")
      ? resolve(dirname(file), specifier)
      : resolveTsconfigAlias(appDir, specifier);
    const target = path && findImportedFile(path);
    if (!target) return null;
    if (seen.has(target)) continue;
    const nested = readExports(appDir, target, readText(target) ?? "", seen);
    if (nested === null) return null;
    for (const name of nested) exported.add(name);
  }
  return exported;
}

/** Leaves out the pairs whose tokens the theme does not declare. */
function renderContrast(css: string[] | null): string {
  const template = readTemplate("contrast.ts");
  if (css === null) return template;
  const theme = parseTheme(css);
  const isDeclared = (token: string) =>
    Object.keys(theme.scopes).every((scope) => hasToken(theme, scope, token));
  return template
    .replace(/^ {2}\{(?: .*\}|\n[^]*?\n {2}\}),\n/gm, (entry) => {
      const tokens = [
        ...entry.matchAll(/\b(?:foreground|background): "([^"]+)"/g),
      ];
      return tokens.every(([, token]) => isDeclared(token!)) ? entry : "";
    })
    .replaceAll("[\n];", "[];");
}

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/**
 * Installs Storybook's own skills when the project lacks them. Returns the
 * instruction files that Storybook changed, after putting their content back.
 */
async function installStorybookSkills(
  files: ProjectFiles,
  run: RunCommandFn | null,
  packageManager: PackageManager,
  result: CommandResult,
): Promise<string[]> {
  const { appDir } = files;
  const root = findGitRoot(appDir) ?? appDir;
  const hasSkills = (folder: string) =>
    [".agents", ".claude"].some((agent) =>
      existsSync(join(folder, agent, "skills", "write-stories", "SKILL.md")),
    );
  if (hasSkills(appDir) || hasSkills(root) || !run) return [];

  // Storybook adds a section of about 14 lines to these files. The block from
  // addSkillPointer replaces that section.
  const before = INSTRUCTION_FILES.map((name) => files.read(name));
  const { command, args } = localCommand(appDir, "storybook", [
    "automigrate",
    "skills",
    "--yes",
  ]);
  const output = await run(command, args, { cwd: appDir, echo: true });
  const changed = INSTRUCTION_FILES.filter((name, index) => {
    const content = before[index]!;
    if (files.read(name) === content) return false;
    if (content === null) rmSync(join(appDir, name));
    else writeFileSync(join(appDir, name), content);
    return true;
  });
  if (output.exitCode !== 0) {
    manualStep(
      result,
      undefined,
      "Storybook could not install its agent skills.",
      formatLocalCommand(
        appDir,
        "storybook",
        "automigrate skills --yes",
        packageManager,
      ),
    );
  }
  if (!hasSkills(appDir) && hasSkills(root)) {
    result.nextSteps.push(
      "Storybook installed its skills in the root of the repository, for every app in it. Before you commit, check the skill folders there and the section that Storybook adds to AGENTS.md or CLAUDE.md.",
    );
  }
  return changed;
}

// Prettier puts a blank line between a comment and a paragraph.
const SKILL_POINTER = `<!-- design-kit:start -->

For every UI change, use the \`design-system\` skill first (or \`design-prototype\` when comparing new design directions before tokens are settled). It names the Storybook skills to use.

<!-- design-kit:end -->`;

const SKILL_BLOCK = /<!-- design-kit:start -->[^]*?<!-- design-kit:end -->/;

export function addSkillPointer(text: string): string {
  if (SKILL_BLOCK.test(text)) return text.replace(SKILL_BLOCK, SKILL_POINTER);
  const before = text.trimEnd();
  return `${before}${before ? "\n\n" : ""}${SKILL_POINTER}\n`;
}

/**
 * Names what only `init` writes and an older version left out. `update` reports
 * it and changes none of it, because people edit these files.
 */
export function describeOldSetup(files: ProjectFiles): Diagnostic[] {
  const { appDir } = files;
  const blocks = INSTRUCTION_FILES.flatMap((file) => {
    const text = files.read(file)?.replaceAll("\r\n", "\n") ?? "";
    const [block] = SKILL_BLOCK.exec(text) ?? [];
    return block === undefined ? [] : [{ file, block }];
  });
  const { scripts = {} } = readManifest(appDir);
  const hasSkills =
    blocks.length > 0 || SKILL_SHIM_FILES.some((path) => files.exists(path));
  // The command must not add what the project left out.
  const command = formatDesignKitCommand(
    appDir,
    [
      "init --yes --components none",
      ...(scripts.prepare?.includes("design-kit update")
        ? []
        : ["--no-prepare"]),
      ...(hasSkills ? [] : ["--no-skills"]),
    ].join(" "),
  );
  const ignored = files.read(".gitignore") ?? "";
  const report = (
    id: string,
    file: string,
    message: string,
    byHand = "",
  ): Diagnostic => ({
    ...{ id: `update.${id}`, severity: "info", file, message },
    fix: `Run "${command}"${byHand}.`,
  });
  return [
    ...blocks
      .filter(({ block }) => block !== SKILL_POINTER)
      .map(({ file }) =>
        report(
          "instructions-outdated",
          file,
          `The Design-Kit text in ${file} is from an older version, or someone changed it. update does not change it.`,
        ),
      ),
    ...(scripts.review === undefined
      ? [
          report(
            "review-script-missing",
            "package.json",
            'package.json has no script "review", which starts the review studio.',
            ', or add "review": "design-kit review" to the scripts',
          ),
        ]
      : []),
    ...(addLines(ignored, [STATE_FOLDER]) === ignored
      ? []
      : [
          report(
            "not-ignored",
            ".gitignore",
            `${STATE_FOLDER} is not in .gitignore, so Prettier checks the private review in it.`,
            `, or add ${STATE_FOLDER} to the file`,
          ),
        ]),
  ];
}

function addLines(text: string, lines: string[]): string {
  const ignored = new Set(
    text.split(/\r?\n/).map((line) => line.trim().replace(/^\/|\/$/g, "")),
  );
  const missing = lines.filter((line) => !ignored.has(line));
  if (missing.length === 0) return text;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${separator}${missing.join("\n")}\n`;
}

type JsonEdit = [path: JSONPath, value: unknown];

/** Sets values and keeps comments, key order, and indentation. */
function editJson(text: string, edits: JsonEdit[]): string {
  const indentation = /^([ \t]+)\S/m.exec(text)?.[1] ?? "  ";
  const formattingOptions = {
    insertSpaces: !indentation.startsWith("\t"),
    tabSize: indentation.startsWith("\t") ? 1 : indentation.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
  return edits.reduce(
    (current, [path, value]) =>
      applyEdits(current, modify(current, path, value, { formattingOptions })),
    text,
  );
}

function indent(text: string, spaces: number): string {
  return text.replaceAll("\n", `\n${" ".repeat(spaces)}`);
}

function manualStep(
  result: CommandResult,
  file: string | undefined,
  message: string,
  snippet: string,
): void {
  result.diagnostics.push({
    id: "init.manual-step",
    severity: "warning",
    message,
    ...(file ? { file } : {}),
    fix: snippet,
  });
}

function mergeResult(target: CommandResult, source: CommandResult): void {
  const known = new Set([...target.created, ...target.updated]);
  target.created.push(...source.created.filter((path) => !known.has(path)));
  target.updated.push(...source.updated.filter((path) => !known.has(path)));
  target.moved.push(...source.moved);
  target.deleted.push(...source.deleted);
  target.skipped.push(...source.skipped);
  target.themeTokensAdded.push(...source.themeTokensAdded);
  target.diagnostics.push(...source.diagnostics);
  target.nextSteps.push(...source.nextSteps);
}
