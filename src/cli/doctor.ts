import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import spawn from "cross-spawn";
import type * as TsMorph from "ts-morph";
import type {
  CommandName,
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { BASE_NAMES, hasStories } from "../core/bases";
import {
  COLOR_SCHEMES,
  type ColorScheme,
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  DesignKitConfigError,
  type DesignKitPaths,
  readDesignKitConfig,
} from "../core/config";
import { describeReplacement, findDeprecatedUses } from "../core/deprecations";
import {
  findStories,
  listNames,
  LOADED_STORY,
  pickComponent,
} from "../core/find-component";
import {
  CN_TABLES,
  type ComponentsConfig,
  createImportResolver,
  detectPackageManager,
  findGitRoot,
  findMissingAliases,
  formatDesignKitCommand,
  isYarnClassic,
  localExecPrefix,
  type PackageManager,
  readComponentsConfig,
  resolveTsconfigAlias,
} from "../core/paths";
import { STATE_FOLDER } from "../core/recovery";
import {
  applyTextEdits,
  findImportedFile,
  moduleSpecifiers,
  parseSource,
  relativeSpecifier,
  withoutScriptExtension,
} from "../core/stories";
import { compareStoryCss } from "../core/story-css";
import { readThemeCssFiles } from "../core/theme-files";
import {
  findStorybookFramework,
  REACT_VITE,
} from "../core/storybook-framework";
import { kitDriftNotice } from "../core/version";
import { hasTailwind } from "../core/tailwind";
import { resolveVite } from "../core/vite";
import { findPlugin } from "../plugins";
import {
  approvalPath,
  hashSource,
  isAbout,
  isReviewed,
  readApprovalFiles,
} from "../review/approval-file";
import { type ApprovalFile, DESIGN_FILE_NAME } from "../review/contract";
import { parseDesignFile } from "../review/design-file";
import {
  listFileChanges,
  missingFor,
  missingTexts,
} from "../review/file-changes";
import { stopTree } from "../review/child-server";
import { fileAt } from "../review/repository";
import type { ItemSources } from "../review/sources";
import { readStorySources } from "../review/story-files";
import { hasLinkedState } from "../review/studio-file";
import { REVIEW_ADDON } from "../storybook/review-settings";
import { describeMissingDarkTheme } from "../theme/contrast";
import { findDarkSwitch, parseTheme } from "../theme/parse";
import type { DarkSwitch } from "../theme/types";
import { checkStoryCoverage } from "../vitest/story-coverage";
import { describeOpenRecoveries } from "./recover";
import { renderSkillCommands } from "./skill";

export interface DoctorOptions extends SharedCliOptions {
  /** Also exit 1 when only warnings exist. */
  strict: boolean;
  /**
   * With `strict`, a `stories.baseline` warning does not fail the run. Doctor
   * still reports it. Default: false.
   */
  allowBaseline?: boolean;
  skipStorybook: boolean;
  /**
   * Check only design-kit.json and the files in design-approvals. That runs no
   * other program, so it also works before the packages are installed.
   * Default: false.
   */
  approvalsOnly?: boolean;
  /**
   * The package manager that the commands in fixes and templates use. Default:
   * the detected one. `init --package-manager` passes its choice, so doctor
   * checks the files that init just wrote against the same runner.
   */
  packageManager?: PackageManager;
}

/** Side effects of a command. Tests replace them. */
export interface DoctorDeps {
  run?: RunCommandFn;
}

/**
 * Runs every check and writes nothing. The exit code is 1 when a check reports
 * an error, and also when `strict` is set and a check reports a warning. With
 * `allowBaseline`, the `stories.baseline` warning does not count. A diagnostic
 * with the severity `info` never counts.
 */
export async function runDoctor(
  options: DoctorOptions,
  deps: DoctorDeps = {},
): Promise<CommandResult> {
  const result = emptyResult("doctor");
  const { diagnostics } = result;
  const appDir = resolve(options.cwd);
  const run = deps.run ?? runCommand;
  const packageManager = options.packageManager ?? detectPackageManager(appDir);

  if (!options.approvalsOnly) {
    diagnostics.push(
      ...describeOpenRecoveries(
        appDir,
        `Run "${formatDesignKitCommand(appDir, "review", packageManager)}". It restores the files first, and so do "promote" and "add".`,
      ),
    );
    await checkReviewFolder(appDir, run, diagnostics);
    checkDesignFile(appDir, diagnostics);
  }
  const config = checkConfig(appDir, diagnostics);
  if (config && !options.approvalsOnly) {
    checkKitVersion(appDir, config, packageManager, diagnostics);
    checkComponentsJson(appDir, config, diagnostics);
    const isTailwind = hasTailwind(appDir, config.paths.theme);
    if (!isTailwind) reportNoTailwind(diagnostics);
    if (!options.skipStorybook) {
      await checkStorybookDoctor(appDir, run, diagnostics);
    }
    checkStorybookFiles(appDir, config, diagnostics);
    for (const problem of compareStoryCss(appDir, config.paths.theme))
      diagnostics.push({
        id: "storybook.css-differs",
        severity: "warning",
        ...problem,
      });
    await checkEslint(appDir, config, run, diagnostics);
    checkStories(appDir, config, packageManager, diagnostics);
    checkCnInstalled(appDir, config, packageManager, diagnostics);
    if (isTailwind)
      await checkCnTheme(appDir, config, packageManager, diagnostics);
    checkDarkTheme(appDir, config, diagnostics);
    checkSkillShims(appDir, packageManager, diagnostics);
    checkDeprecatedUses(appDir, packageManager, diagnostics);
  }
  if (config) await checkApprovals(appDir, config, packageManager, diagnostics);

  const failed = diagnostics.some(
    ({ id, severity }) =>
      severity === "error" ||
      (severity === "warning" &&
        options.strict &&
        !(options.allowBaseline && id === "stories.baseline")),
  );
  result.ok = !failed;
  result.exitCode = failed ? 1 : 0;
  return result;
}

function checkConfig(
  appDir: string,
  diagnostics: Diagnostic[],
): DesignKitConfig | null {
  const report = (message: string) =>
    diagnostics.push({
      id: "config.invalid",
      severity: "error",
      message,
      file: CONFIG_FILE_NAME,
    });

  let config: DesignKitConfig;
  try {
    config = readDesignKitConfig(appDir);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    report(error.errors.join(" "));
    return null;
  }
  for (const key of ["ui", "theme"] as const) {
    if (!existsSync(join(appDir, config.paths[key]))) {
      report(`paths.${key} is ${config.paths[key]}, which does not exist.`);
    }
  }
  return config;
}

function checkKitVersion(
  appDir: string,
  config: DesignKitConfig,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): void {
  const update = formatDesignKitCommand(appDir, "update", packageManager);
  const report = (message: string, file: string) =>
    diagnostics.push({
      id: "kit.update-available",
      severity: "warning",
      message,
      file,
      fix: update,
    });

  // DESIGN_KIT_NO_UPDATE_CHECK hides notices, not the results of a check that
  // the user asked for.
  const notice = kitDriftNotice(config.kitVersion, undefined, update);
  if (notice) report(notice, CONFIG_FILE_NAME);

  for (const template of renderManagedTemplates(
    appDir,
    config,
    packageManager,
  )) {
    const recorded = config.templateHashes?.[template.path];
    const current = readText(join(appDir, template.path));
    if (
      recorded !== undefined &&
      current !== null &&
      hasHash(current, recorded) &&
      !hasHash(current, sha256(template.content))
    ) {
      report(
        "The file differs from the template in the installed Design-Kit, and nobody has edited it.",
        template.path,
      );
    }
  }
}

function reportNoTailwind(diagnostics: Diagnostic[]): void {
  diagnostics.push({
    id: "tailwind.none",
    severity: "info",
    message:
      "The app does not use Tailwind CSS, so the lint rules for its classes are off.",
    file: "package.json",
  });
}

function checkComponentsJson(
  appDir: string,
  config: DesignKitConfig,
  diagnostics: Diagnostic[],
): void {
  const invalid = (message: string) =>
    diagnostics.push({
      id: "components.invalid",
      severity: "error",
      message,
      file: "components.json",
    });

  const components = readComponentsConfig(appDir);
  if (!components.ok) {
    const usesShadcn = Object.keys(config.upstreamComponents ?? {}).length > 0;
    if (components.reason !== "missing" || usesShadcn)
      invalid(components.message);
    return;
  }
  const { aliases, resolved, base, style } = components.config;
  for (const { key, message, stopsShadcn } of findMissingAliases(
    appDir,
    components.config,
  )) {
    diagnostics.push({
      id: "components.invalid",
      // `add` and `promote` need the ui folder, and `add` needs shadcn.
      severity: key === "ui" || stopsShadcn ? "error" : "warning",
      message,
      file: "components.json",
    });
  }
  if (
    resolved.ui !== null &&
    normalizePath(resolved.ui) !== normalizePath(config.paths.ui)
  ) {
    invalid(
      `The ui alias "${aliases.ui}" resolves to ${resolved.ui}, but paths.ui in design-kit.json is ${config.paths.ui}.`,
    );
  }
  if (!hasStories(base)) {
    diagnostics.push({
      id: "components.base",
      severity: "info",
      message: `The shadcn style "${style}" is for ${BASE_NAMES[base]}, and the registry of stories has none for it. So "add" writes the fallback story.`,
      file: "components.json",
    });
  }
}

async function checkStorybookDoctor(
  appDir: string,
  run: RunCommandFn,
  diagnostics: Diagnostic[],
): Promise<void> {
  const { command, args } = localCommand(appDir, "storybook", ["doctor"]);
  const output = await run(command, args, { cwd: appDir });
  if (output.exitCode === 0) return;
  diagnostics.push({
    id: "storybook.doctor",
    severity: "error",
    message: `"storybook doctor" failed:\n${combinedOutput(output)}`,
  });
}

function checkStorybookFiles(
  appDir: string,
  config: DesignKitConfig,
  diagnostics: Diagnostic[],
): void {
  const main = findConfigFile(appDir, ".storybook/main");
  const mainText = (main !== null && readText(join(appDir, main))) || "";
  const hasMain = /\bcreateStorybookMain\b/.test(mainText);
  const problem = findPlugin(config.framework)?.check?.({
    file: main,
    text: mainText,
  });
  if (problem) diagnostics.push(problem);
  if (!hasMain && !mainText.includes(REVIEW_ADDON)) {
    diagnostics.push({
      id: "storybook.addon",
      severity: "warning",
      message: `The previews of design-kit review do not work. Add "${REVIEW_ADDON}" to addons in .storybook/main.ts.`,
      file: main ?? ".storybook/main.ts",
    });
  }

  const manager = findConfigFile(appDir, ".storybook/manager");
  const text = manager === null ? null : readText(join(appDir, manager));
  if (!text || !/\b(registerTagBadges|tagBadgeConfig)\b/.test(text)) {
    diagnostics.push({
      id: "storybook.badges",
      severity: "warning",
      message:
        "The Storybook sidebar shows no status badges. Call registerTagBadges() from @devdogsuga/design-kit/storybook, or from @devdogsuga/design-kit/storybook/base in an app without React.",
      file: manager ?? ".storybook/manager.ts",
    });
  }
}

async function checkEslint(
  appDir: string,
  config: DesignKitConfig,
  run: RunCommandFn,
  diagnostics: Diagnostic[],
): Promise<void> {
  const file = findRouteFile(appDir, config.paths.routes);
  const report = (message: string, fix?: string) =>
    diagnostics.push({
      id: "eslint.preset-missing",
      severity: "error",
      message,
      file: findConfigFile(appDir, "eslint.config") ?? undefined,
      fix:
        fix ??
        'Add { ignores: ["storybook-static/**"] } and ...designKit({ rootDir: import.meta.dirname }) from "@devdogsuga/design-kit/eslint" to the ESLint config.',
    });

  const { command, args } = localCommand(appDir, "eslint", [
    "--print-config",
    file,
  ]);
  const output = await run(command, args, { cwd: appDir });
  if (output.exitCode !== 0) {
    if (!isInstalled(appDir, "eslint")) {
      report(
        "ESLint is not installed, so no rule checks the imports of drafts.",
        "Add eslint to devDependencies in package.json and install the packages.",
      );
      return;
    }
    report(
      `ESLint could not read its config for ${file}:\n${combinedOutput(output)}`,
    );
    return;
  }
  const computed = parseEslintConfig(output.stdout);
  if (!computed) {
    report(`ESLint has no config for ${file}.`);
    return;
  }

  const rule = computed.rules?.["boundaries/dependencies"];
  const level: unknown = Array.isArray(rule) ? rule[0] : rule;
  if (level === undefined || level === 0 || level === "off") {
    report(
      `The rule boundaries/dependencies is ${level === undefined ? "missing" : "off"} for ${file}.`,
    );
    return;
  }

  const settings = computed.settings?.["boundaries/elements"];
  const elements = (Array.isArray(settings) ? (settings as unknown[]) : []).map(
    (element) => (element ?? {}) as { type?: unknown; pattern?: unknown },
  );
  const mismatches = boundaryElements(config.paths).flatMap(
    ([type, expected]) => {
      const patterns = elements
        .filter((element) => element.type === type)
        .map(({ pattern }) =>
          typeof pattern === "string"
            ? normalizePath(pattern)
            : JSON.stringify(pattern),
        );
      if (patterns.length > 1) {
        return [
          `"${type}" is registered ${patterns.length} times (${patterns.join(", ")}), but only ${expected} may have that type`,
        ];
      }
      return patterns[0] === normalizePath(expected)
        ? []
        : [
            `"${type}" is ${patterns[0] ?? "missing"}, but design-kit.json has ${expected}`,
          ];
    },
  );
  if (mismatches.length > 0) {
    report(
      `The ESLint folders do not match design-kit.json. ${mismatches.join(". ")}.`,
    );
  }
}

/** The elements that `designKit()` in src/eslint/index.ts registers. */
function boundaryElements(paths: DesignKitPaths): [string, string][] {
  return [
    ["ui-draft", paths.draft],
    ["ui", paths.ui],
    ["components", paths.components],
    ["routes", paths.routes],
    ["app", "src"],
  ];
}

/** A source file in `routes`. ESLint also accepts the path of a missing file. */
function findRouteFile(appDir: string, routes: string): string {
  const found = listFiles(join(appDir, routes)).find(
    (file) =>
      file.endsWith(".tsx") && !/\.(test|spec|stories|gen)\.tsx$/.test(file),
  );
  return posix.join(routes, found ?? "index.tsx");
}

interface ComputedEslintConfig {
  rules?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

function parseEslintConfig(stdout: string): ComputedEslintConfig | null {
  // A config file may print text of its own before the JSON. ESLint prints
  // "undefined" for an ignored file.
  for (const match of stdout.matchAll(/^\{/gm)) {
    try {
      return JSON.parse(stdout.slice(match.index)) as ComputedEslintConfig;
    } catch {
      // Not the start of the config.
    }
  }
  return null;
}

function checkStories(
  appDir: string,
  config: DesignKitConfig,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): void {
  for (const { file, rule, message } of checkStoryCoverage({ rootDir: appDir })
    .failures) {
    // config.invalid already reports the missing folder.
    if (rule === "missing-folder") continue;
    diagnostics.push({
      id: "stories.coverage",
      severity: "error",
      message: `${message} (${rule})`,
      file,
    });
  }

  const count = config.storyCoverage?.exclude?.length ?? 0;
  if (count > 0) {
    diagnostics.push({
      id: "stories.baseline",
      severity: "warning",
      message: `storyCoverage.exclude lists ${count} ${count === 1 ? "component" : "components"} not yet agreed.`,
      file: CONFIG_FILE_NAME,
      fix: `Review ${count === 1 ? "it" : "them"} with "${formatDesignKitCommand(appDir, "review", packageManager)}". Until then, "${formatDesignKitCommand(appDir, "doctor --strict --allow-baseline", packageManager)}" does not fail on this warning.`,
    });
  }
}

function checkCnInstalled(
  appDir: string,
  config: DesignKitConfig,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): void {
  const manifest = readManifest(appDir);
  if (manifest.dependencies?.cn || manifest.devDependencies?.cn) return;

  const { ui, draft, components } = config.paths;
  const files = new Set(
    [ui, draft, components].flatMap((folder) =>
      listFiles(join(appDir, folder))
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
        .map((file) => posix.join(folder, file)),
    ),
  );
  // `init` does not install cn for a project with its own helper.
  let localUtils: LocalUtils | null | undefined;
  for (const file of files) {
    if (!importsCn(readText(join(appDir, file)) ?? "", file)) continue;
    if (localUtils === undefined) localUtils = findLocalUtils(appDir);
    diagnostics.push({
      id: "cn.missing",
      severity: "error",
      message: 'The file imports "cn", but package.json does not list it.',
      file,
      fix: localUtils
        ? `Import cn from "${workingSpecifier(appDir, localUtils, dirname(join(appDir, file)))}".`
        : formatDesignKitCommand(appDir, "init", packageManager),
    });
  }
}

/** The import that `add` would write for the helper. */
function workingSpecifier(
  appDir: string,
  { specifier, file }: LocalUtils,
  fromFolder: string,
): string {
  const match = createImportResolver(appDir).match(specifier, file, fromFolder);
  return match === "same" || match === "unknown"
    ? specifier
    : relativeSpecifier(fromFolder, withoutScriptExtension(file));
}

function importsCn(source: string, fileName = "file.tsx"): boolean {
  // Loading ts-morph is slow, and most files fail this test.
  if (!/["'`]cn["'`]/.test(source)) return false;
  return importedModules(source, fileName).some((name) => name === "cn");
}

/**
 * Modules that a file imports, requires, or loads with `import()`. TypeScript's
 * `preProcessFile` skips `` import(`cn`) ``, so the syntax tree adds a template
 * literal without substitutions.
 */
function importedModules(source: string, fileName: string): string[] {
  const ts = loadTs();
  const names = ts
    .preProcessFile(source, true, true)
    .importedFiles.map(({ fileName: name }) => name);
  if (!source.includes("`")) return names;
  const visit = (node: Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const [argument] = node.arguments;
      if (argument && ts.isNoSubstitutionTemplateLiteral(argument)) {
        names.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(ts, source, fileName));
  return names;
}

/**
 * Utilities that take a spacing name. The cn:build script leaves out the ones
 * that no source file uses, and then `cn` merges no classes of that utility.
 */
const SPACING_UTILITIES = [
  ...["p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe", "pbs", "pbe"],
  ...["m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me", "mbs", "mbe"],
  ...["gap", "gap-x", "gap-y", "space-x", "space-y"],
  ...["w", "h", "size", "min-w", "min-h", "max-w", "max-h"],
  ...["inline", "block"],
  ...["inset", "inset-x", "inset-y", "inset-s", "inset-e", "start", "end"],
  ...["top", "right", "bottom", "left"],
  ...["translate", "translate-x", "translate-y", "translate-z"],
  ...["scroll-m", "scroll-mx", "scroll-my", "scroll-mt", "scroll-mr"],
  ...["scroll-mb", "scroll-ml", "scroll-ms", "scroll-me"],
  ...["scroll-p", "scroll-px", "scroll-py", "scroll-pt", "scroll-pr"],
  ...["scroll-pb", "scroll-pl", "scroll-ps", "scroll-pe"],
  ...["basis", "indent"],
  ...["border-spacing", "border-spacing-x", "border-spacing-y"],
];

/** Classes that look like a spacing utility with a name, but set no spacing. */
const OTHER_CLASSES = new Set([
  "inset-ring",
  "space-x-reverse",
  "space-y-reverse",
]);

/** Two classes of one utility for each name. The second is `rival`. */
interface ClassPairs {
  utilities: readonly string[];
  names: readonly string[];
  rival: string;
}

const classPair = (utility: string, name: string, rival: string) =>
  `${utility}-${name} ${utility}-${rival}`;

async function checkCnTheme(
  appDir: string,
  config: DesignKitConfig,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): Promise<void> {
  const report = (
    message: string,
    file: string,
    fix = formatDesignKitCommand(
      appDir,
      "init --custom-tokens on",
      packageManager,
    ),
  ) =>
    diagnostics.push({
      id: "cn.custom-theme",
      severity: "error",
      message,
      file,
      fix,
    });

  let theme: ThemeInfo;
  try {
    theme = readThemeInfo(appDir, config.paths.theme);
  } catch (error) {
    report(
      `The theme file cannot be parsed. ${errorMessage(error)}`,
      config.paths.theme,
    );
    return;
  }
  const { text, spacing } = theme.customNames;
  if (text.length + spacing.length === 0) return;
  // The project's own helper merges classes, so the cn tables do not apply.
  if (findLocalUtils(appDir)) return;
  const names = [
    ...text.map((name) => `--text-${name}`),
    ...spacing.map((name) => `--spacing-${name}`),
  ].join(", ");

  if (!resolveSourceFile(resolveTsconfigAlias(appDir, "cn"))) {
    report(
      `The theme declares ${names}. tsconfig.json has no "cn" path that points at a local module, so "cn" drops classes that use those names.`,
      "tsconfig.json",
    );
    return;
  }

  const aliases = ["vite.config", "vitest.config"].flatMap((stem) => {
    const file = findConfigFile(appDir, stem);
    const text = file === null ? null : readText(join(appDir, file));
    const alias = text === null ? null : readCnAlias(join(appDir, file!), text);
    return alias ? [{ file: file!, stem, alias }] : [];
  });
  // Vitest may get the alias from the Vite config, so only Vite must have one.
  if (!aliases.some(({ stem }) => stem === "vite.config")) {
    report(
      `The theme declares ${names}. The Vite config has no /^cn$/ alias, so "cn" drops classes that use those names.`,
      findConfigFile(appDir, "vite.config") ?? "vite.config.ts",
    );
    return;
  }
  const broken = aliases.filter(({ alias }) => alias.module === null);
  for (const { file, alias } of broken) {
    report(
      alias.objectAlias
        ? `${file} has no /^cn$/ alias; the object alias for "cn" (${alias.replacement}) also matches "cn/engine".`
        : alias.shadowed
          ? `An earlier alias (${alias.replacement}) shadows /^cn$/ in ${file}. Put { find: /^cn$/, replacement: resolve(import.meta.dirname, "${CN_MODULE}") } first.`
          : alias.path === null
            ? `Design-Kit cannot read the path ${alias.replacement} of the /^cn$/ alias.`
            : `The /^cn$/ alias points at ${alias.path}, ${isAbsolute(alias.path) ? "which does not exist" : "but Vite needs an absolute path"}.`,
      file,
      `Set the replacement to resolve(import.meta.dirname, "${CN_MODULE}").`,
    );
  }
  if (broken.length > 0) return;

  // Evaluate every distinct alias target across Vite and Vitest configs.
  const buildTables = `${packageManager} run cn:build`;
  const pairs: ClassPairs[] = [
    { utilities: ["text"], names: text, rival: "white" },
    {
      utilities: SPACING_UTILITIES,
      // "2" is a stock name, so its result shows whether the tables know the utility.
      names: spacing.length > 0 ? ["2", ...spacing] : [],
      rival: "4",
    },
  ];
  const seenModules = new Set<string>();
  for (const { alias } of aliases) {
    const module = alias.module!;
    if (seenModules.has(module)) continue;
    seenModules.add(module);

    const file = toAppPath(appDir, module);
    const imports = scanCnImports(appDir, module);
    if (imports.missingTables !== null) {
      report(
        `The module imports the cn tables from ${imports.missingTables}, and that file does not exist. The cn:build script writes it.`,
        file,
        buildTables,
      );
      continue;
    }
    const evaluated = await evaluateCn(appDir, module, imports.aliases, pairs);
    if ("error" in evaluated) {
      report(
        `The local cn module does not run. ${evaluated.error}`,
        file,
        "Fix the error in the module, then run doctor again.",
      );
      continue;
    }
    const merge = (input: string) =>
      evaluated.outputs[input]!.trim().split(/\s+/);
    const dropped = text.filter((name) => {
      const kept = merge(classPair("text", name, "white"));
      return !kept.includes(`text-${name}`) || !kept.includes("text-white");
    });
    const overrides = (utility: string, name: string) =>
      merge(classPair(utility, name, "4")).join(" ") === `${utility}-4`;
    const known =
      spacing.length > 0
        ? SPACING_UTILITIES.filter((utility) => overrides(utility, "2"))
        : [];
    const unmerged = spacing.flatMap((name) => {
      const utility = known.find(
        (entry) =>
          !OTHER_CLASSES.has(`${entry}-${name}`) && !overrides(entry, name),
      );
      return utility ? [{ name, classes: classPair(utility, name, "4") }] : [];
    });
    if (dropped.length + unmerged.length > 0) {
      const problems = [
        ...(dropped.length > 0
          ? [`cn("text-${dropped[0]} text-white") drops a class.`]
          : []),
        ...(unmerged.length > 0
          ? [`cn("${unmerged[0]!.classes}") keeps both classes.`]
          : []),
      ];
      const affected = [
        ...dropped.map((name) => `--text-${name}`),
        ...unmerged.map(({ name }) => `--spacing-${name}`),
      ];
      report(
        `${problems.join(" ")} Run the cn:build script. Affected names: ${affected.join(", ")}.`,
        file,
        buildTables,
      );
    }
  }
}

/**
 * Follows the local imports of the `cn` module. `missingTables` is the import
 * path of a `cn-tables` file that does not exist yet. `aliases` maps the other
 * tsconfig import paths to files, because the child process does not load the
 * Vite config of the app.
 */
function scanCnImports(
  appDir: string,
  module: string,
): { missingTables: string | null; aliases: Record<string, string> } {
  const aliases: Record<string, string> = {};
  const files = new Set([module]);
  // A Set also visits the files that the loop adds.
  for (const file of files) {
    for (const { text } of moduleSpecifiers(readText(file) ?? "", file)) {
      // Inside these modules, "cn" means the package.
      if (text === "cn") continue;
      const isRelative = text.startsWith(".");
      const path = isRelative
        ? resolve(dirname(file), text)
        : resolveTsconfigAlias(appDir, text);
      if (path === null) continue;
      const target = findImportedFile(path);
      const isTables =
        basename(withoutScriptExtension(path)) === basename(CN_TABLES, ".ts");
      if (target === null) {
        if (isTables) return { missingTables: text, aliases };
        continue;
      }
      if (!isRelative) aliases[text] = target;
      // The tables are generated, long, and import nothing.
      if (!isTables && /\.[cm]?[jt]sx?$/.test(target)) files.add(target);
    }
  }
  return { missingTables: null, aliases };
}

const EVALUATE_TIMEOUT_MS = 60_000;

/**
 * Calls `cn` from a local module once for each pair of classes, and returns each
 * result under its input. The module runs in a child process, because its code
 * may print to stdout, which holds only the JSON result under `--json`. The
 * child builds the pairs, because Windows limits the length of a command.
 */
async function evaluateCn(
  appDir: string,
  module: string,
  aliases: Record<string, string>,
  pairs: readonly ClassPairs[],
): Promise<{ outputs: Record<string, string> } | { error: string }> {
  let vite: string;
  try {
    vite = resolveVite(appDir);
  } catch {
    return { error: "Vite is not installed in the project." };
  }
  // The module shares stdout with the answer, so the answer has a marker.
  const marker = `design-kit-${randomUUID()}:`;
  const request = {
    vite: pathToFileURL(vite).href,
    appDir,
    module,
    aliases: Object.entries(aliases),
    pairs,
    marker,
  };
  const output = await runCommand(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const request = ${JSON.stringify(request)};\n${EVALUATE_CN_SCRIPT}`,
    ],
    { cwd: appDir, timeout: EVALUATE_TIMEOUT_MS },
  );
  const answer = output.stdout
    .slice(output.stdout.lastIndexOf(marker))
    .split("\n", 1)[0]!;
  if (!answer.startsWith(marker)) {
    return {
      error:
        `Its process ended with exit code ${output.exitCode} and no result. ${combinedOutput(output)}`.trim(),
    };
  }
  return JSON.parse(answer.slice(marker.length)) as
    { outputs: Record<string, string> } | { error: string };
}

// configFile is false because Vite would otherwise run the plugins of the app,
// and some of them write files. The script ends the process itself, because the
// module may leave a timer or a server open.
const EVALUATE_CN_SCRIPT = `
import { writeSync } from "node:fs";
let answer;
try {
  const { runnerImport } = await import(request.vite);
  const alias = request.aliases.map(([name, replacement]) => ({
    find: new RegExp("^" + name.replace(/[^\\w/]/g, "\\\\$&") + "$"),
    replacement,
  }));
  const loaded = await runnerImport(request.module, {
    root: request.appDir,
    configFile: false,
    logLevel: "silent",
    resolve: { alias },
  });
  const { cn } = loaded.module;
  if (typeof cn !== "function") {
    throw new Error("It does not export a function named cn.");
  }
  cn("text-white");
  const outputs = {};
  for (const { utilities, names, rival } of request.pairs) {
    for (const name of names) {
      for (const utility of utilities) {
        // The same text as classPair().
        const input = utility + "-" + name + " " + utility + "-" + rival;
        outputs[input] = String(cn(input));
      }
    }
  }
  answer = { outputs };
} catch (error) {
  answer = { error: String(error?.message ?? error) };
}
writeSync(1, "\\n" + request.marker + JSON.stringify(answer) + "\\n");
process.exit(0);
`;

function resolveSourceFile(path: string | null): string | null {
  if (path === null) return null;
  const candidates = [
    path,
    ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"].map(
      (suffix) => path + suffix,
    ),
  ];
  const found = candidates.find(
    (candidate) =>
      /\.[cm]?[jt]sx?$/.test(candidate) && readText(candidate) !== null,
  );
  return found ? resolve(found) : null;
}

/** The contrast test fails for the same reason and with the same text. */
function findMissingDarkTheme(
  appDir: string,
  config: Pick<DesignKitConfig, "paths" | "colorSchemes">,
): { file: string; message: string } | null {
  const { foundations, theme } = config.paths;
  const file = findConfigFile(
    appDir,
    posix.join(normalizePath(foundations), "design-kit.test"),
  );
  const test = file === null ? null : readText(join(appDir, file));
  if (file === null || test === null || readText(join(appDir, theme)) === null)
    return null;
  if (!usesDefaultScopes(test, file)) return null;
  const message = describeMissingDarkTheme(
    readThemeCssFiles([theme], appDir),
    config.colorSchemes,
    file,
  );
  return message === null ? null : { file, message };
}

/**
 * Reports whether a call of `defineDesignKitTests` passes no `scopes`. Returns
 * false when only running the file would show it.
 */
function usesDefaultScopes(source: string, file: string): boolean {
  const ts = loadTs();
  let isDefault = false;
  const visit = (node: TsMorph.ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      /\bdefineDesignKitTests$/.test(node.expression.getText())
    ) {
      const [options] = node.arguments;
      isDefault ||=
        options !== undefined &&
        ts.isObjectLiteralExpression(options) &&
        options.properties.every(
          (property) =>
            !ts.isSpreadAssignment(property) &&
            property.name?.getText().replace(/["']/g, "") !== "scopes",
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(ts, source, file));
  return isDefault;
}

function checkDarkTheme(
  appDir: string,
  config: DesignKitConfig,
  diagnostics: Diagnostic[],
): void {
  try {
    const found = findMissingDarkTheme(appDir, config);
    if (found) {
      diagnostics.push({
        id: "theme.dark-scope",
        severity: "warning",
        ...found,
      });
    }
  } catch {
    // The check of the cn tables reports a theme file that cannot be parsed.
  }

  const { paths } = config;
  const darkSwitch = readDarkSwitch(appDir, paths.theme);
  const colorSchemes =
    config.colorSchemes ?? detectColorSchemes(appDir, paths.theme);
  const file = ".storybook/preview.ts";
  if (
    darkSwitch?.kind !== "other" ||
    !hasThemeSwitcher(colorSchemes) ||
    // Someone who edited the file may have added a decorator that works.
    !hasHash(
      readText(join(appDir, file)) ?? "",
      sha256(
        renderPreview(appDir, paths, colorSchemes, otherFramework(appDir)),
      ),
    )
  ) {
    return;
  }
  diagnostics.push({
    id: "theme.dark-switch",
    severity: "warning",
    message: `The dark theme is in the rules for ${darkSwitch.selector}. The decorators of @storybook/addon-themes set classes or one attribute with a value, so the previews show the light theme for both color schemes.`,
    file,
    fix: 'Write a decorator that sets it, or give the dark theme a selector such as .dark or [data-theme="dark"].',
  });
}

function checkSkillShims(
  appDir: string,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): void {
  for (const { path: file, template } of SKILL_SHIMS) {
    const text = readText(join(appDir, file));
    if (
      text === null ||
      frontmatter(text) === frontmatter(readTemplate(template))
    ) {
      continue;
    }
    diagnostics.push({
      id: "skill.outdated",
      severity: "warning",
      message:
        "The frontmatter of the skill differs from the installed Design-Kit.",
      file,
      fix: formatDesignKitCommand(appDir, "update", packageManager),
    });
  }
}

function checkDeprecatedUses(
  appDir: string,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): void {
  const fix = describeReplacement(
    formatDesignKitCommand(appDir, "review", packageManager),
  );
  for (const use of findDeprecatedUses({ fs, path }, appDir))
    diagnostics.push({ ...use, severity: "warning", fix });
}

/** How many files one warning names. */
const MAX_NAMED_FILES = 5;

function nameFiles(files: readonly string[]): string {
  const more = files.length - MAX_NAMED_FILES;
  return `${files.slice(0, MAX_NAMED_FILES).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/**
 * Checks the folder where `review` keeps its files on this computer. An app
 * without the folder starts Git only in a repository.
 */
async function checkReviewFolder(
  appDir: string,
  run: RunCommandFn,
  diagnostics: Diagnostic[],
): Promise<void> {
  if (await hasLinkedState(appDir)) {
    diagnostics.push({
      id: "review.state-linked",
      severity: "error",
      message: `${STATE_FOLDER} is a link, so "design-kit review" refuses to start. It would show and change the review of another folder.`,
      file: STATE_FOLDER,
      fix: `Delete the link ${STATE_FOLDER}. The next review makes a folder.`,
    });
    return;
  }
  const hasFolder = existsSync(join(appDir, STATE_FOLDER));
  if (!hasFolder && findGitRoot(appDir) === null) return;
  const listed = async (...flags: string[]) => {
    const { exitCode, stdout } = await run(
      "git",
      ["ls-files", "-z", ...flags, "--", STATE_FOLDER],
      { cwd: appDir },
    );
    // Without Git or a repository, nothing can take the folder. The file that
    // ignores the others holds nothing private.
    return exitCode === 0
      ? stdout
          .split("\0")
          .filter((file) => file && file !== `${STATE_FOLDER}/.gitignore`)
      : [];
  };
  // The next commit has these, also after someone deleted the folder.
  const added = await listed("--cached");
  const files = hasFolder
    ? [...added, ...(await listed("--others", "--exclude-standard"))]
    : added;
  if (files.length === 0) return;
  diagnostics.push({
    id: "review.not-ignored",
    severity: "warning",
    message: `Git does not ignore ${nameFiles(files)}. ${STATE_FOLDER} holds the private review of this computer and the token for agents.`,
    file: STATE_FOLDER,
    fix: `Add "${STATE_FOLDER}/" to .gitignore.${added.length > 0 ? ` Then run "git rm -r --cached ${STATE_FOLDER}", which keeps the files on this computer.` : ""}`,
  });
}

/** The studio approves nothing while design-review.json has a problem. */
function checkDesignFile(appDir: string, diagnostics: Diagnostic[]): void {
  const report = (message: string) =>
    diagnostics.push({
      id: "review.designs-invalid",
      severity: "error",
      message,
      file: DESIGN_FILE_NAME,
    });
  const file = join(appDir, DESIGN_FILE_NAME);
  if (!existsSync(file)) return;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    report(`The file cannot be read. ${errorMessage(error)}`);
    return;
  }
  const result = parseDesignFile(text);
  if (!result.ok) result.errors.forEach(report);
}

/**
 * Compares the files in design-approvals with the app. It works out again which
 * files each story reaches, because a change can also lead an import to another
 * file. It needs no Storybook, so the story files on disk stand for its items.
 */
async function checkApprovals(
  appDir: string,
  config: DesignKitConfig,
  packageManager: PackageManager,
  diagnostics: Diagnostic[],
): Promise<void> {
  const { approvals, damaged } = await readApprovalFiles(appDir);
  const warn = (id: string, warning: Omit<Diagnostic, "id" | "severity">) =>
    diagnostics.push({ id, severity: "warning", ...warning });
  for (const { file, message } of damaged) {
    warn("approvals.invalid", { message, file });
  }
  const command = formatDesignKitCommand(appDir, "review", packageManager);
  const all = Object.values(approvals);
  // A damaged file can be about any of the components without one.
  if (damaged.length === 0)
    reportAbsentApprovals(appDir, config, all, command, diagnostics);
  if (all.length === 0) return;

  const hashes = new Map<string, string | null>();
  const hashOf = (path: string): string | null => {
    let hash = hashes.get(path);
    if (hash === undefined) {
      const file = fileAt(appDir, path);
      hash = file === null ? null : hashSource(readFileSync(file));
      hashes.set(path, hash);
    }
    return hash;
  };
  const bytesOf = (
    paths: string[],
  ): Pick<ItemSources, "files" | "missing" | "problems"> => ({
    files: Object.fromEntries(
      paths.flatMap((path) => {
        const hash = hashOf(path);
        return hash === null ? [] : [[path, hash]];
      }),
    ),
  });
  const present: ApprovalFile[] = [];
  for (const approval of all) {
    const { item, name, storyFile, files } = approval;
    const file = approvalPath(item) ?? undefined;
    try {
      const covered = Object.keys(files);
      const missing = covered.filter((path) => hashOf(path) === null);
      const isGone =
        (storyFile !== undefined && !isFile(join(appDir, storyFile))) ||
        (covered.length > 0 && missing.length === covered.length);
      if (!isGone) present.push(approval);
      else {
        warn("approvals.orphaned", {
          message: `The approval of ${name} is for a component that no longer exists at ${storyFile ?? covered[0]}.`,
          file,
          fix: `Delete ${file}. If the component moved, review it again with "${command}".`,
        });
      }
    } catch (error) {
      warn("approvals.invalid", {
        message: `The approval in ${file} cannot be checked. ${errorMessage(error)}`,
        file,
        fix: "Restore the file from Git, or delete it and approve the item again.",
      });
    }
  }

  // Nobody reviewed these, so it says nothing that their files changed.
  for (const { item, name, proposedBy } of present.filter(
    (approval) => !isReviewed(approval),
  ))
    diagnostics.push({
      id: "approvals.unreviewed",
      severity: "info",
      message: `${proposedBy} promoted ${name} without a review.`,
      file: approvalPath(item) ?? undefined,
      fix: `Review it with "${command}".`,
    });

  const reviewed = present.filter(isReviewed);
  if (reviewed.length === 0) return;
  const reached = await readStorySources(
    appDir,
    config,
    reviewed.flatMap(({ storyFile }) => storyFile ?? []),
  );
  for (const { item, name, proposedBy, storyFile, files } of reviewed) {
    // An old approval names no story. Only the bytes of its files say something.
    const now =
      (storyFile === undefined ? undefined : reached[storyFile]) ??
      bytesOf(Object.keys(files));
    const changes = listFileChanges(files, now).map(({ path, kind }) => {
      if (kind !== "gone") return `${path} ${kind === "new" ? "is new" : kind}`;
      return `${path} is ${hashOf(path) === null ? "gone" : "not used any more"}`;
    });
    const file = approvalPath(item) ?? undefined;
    if (changes.length === 0) {
      const missing = missingTexts(missingFor(files, now), true);
      if (missing.length > 0)
        warn("approvals.unbuilt", {
          message: `The approval of ${name} cannot be checked. ${missing.join(". ")}.`,
          file,
        });
      const unread = (now.problems ?? []).map(({ text }) => text);
      if (unread.length > 0)
        warn("approvals.unreadable", {
          message: `The approval of ${name} cannot be checked. ${unread.join(". ")}.`,
          file,
        });
      continue;
    }
    warn("approvals.outdated", {
      message: `${name} is not the version that ${proposedBy} approved: ${nameFiles(changes)}.`,
      file,
      fix: `Review it again with "${command}".`,
    });
  }
}

/**
 * Names the `ui` components that nobody approved and nobody promoted without a
 * review, such as the ones from before the studio. A component without a story,
 * or in `storyCoverage.exclude`, has a report of its own.
 */
function reportAbsentApprovals(
  appDir: string,
  { paths, storyCoverage }: DesignKitConfig,
  approvals: readonly ApprovalFile[],
  command: string,
  diagnostics: Diagnostic[],
): void {
  const ui = posix.normalize(paths.ui).replace(/\/$/, "");
  const excluded = new Set(
    storyCoverage?.exclude?.map((entry) =>
      posix.normalize(entry.replaceAll("\\", "/")),
    ),
  );
  if (!existsSync(join(appDir, ui))) return;
  const files = listNames(join(appDir, ui));
  const names = [
    ...new Set(
      files
        .filter((file) => LOADED_STORY.test(file))
        .map((file) => file.replace(LOADED_STORY, "")),
    ),
  ]
    .sort()
    .flatMap((name) => {
      const found = pickComponent(files, name);
      if (found.kind !== "file" || excluded.has(`${ui}/${found.name}`))
        return [];
      const [story = ""] = findStories(join(appDir, ui, found.name));
      return approvals.some((one) => isAbout(one, `${ui}/${basename(story)}`))
        ? []
        : [name];
    });
  if (names.length === 0) return;
  const isOne = names.length === 1;
  diagnostics.push({
    id: "approvals.absent",
    severity: "info",
    message: `${names.length} ${isOne ? "component" : "components"} in ${ui} ${isOne ? "has" : "have"} no approval file: ${nameFiles(names)}.`,
    file: ui,
    fix: `Review ${isOne ? "it" : "them"} with "${command}".`,
  });
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function frontmatter(text: string): string | null {
  return (
    /^---\n([^]*?)\n---(\n|$)/.exec(text.replaceAll("\r\n", "\n"))?.[1] ?? null
  );
}

// The rest of this file is shared with init.ts and update.ts.

export const CN_MODULE = "src/lib/cn.ts";
export { CN_TABLES };

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;

/** Loads on first use, because ts-morph is slow to load. */
function loadTs(): Ts {
  return (createRequire(import.meta.url)("ts-morph") as typeof TsMorph).ts;
}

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

export interface LocalUtils {
  /** `aliases.utils` from components.json, such as "~/lib/cn". */
  specifier: string;
  /** Absolute path of the helper file. */
  file: string;
  /** Names that the helper file exports. */
  exports: ExportedNames;
}

/**
 * Finds the `cn` helper of a project that does not use the cn package. Returns
 * null, and the commands keep their cn setup, unless all of these hold:
 *
 * - package.json lists "cn" in neither `dependencies` nor `devDependencies`.
 * - `aliases.utils` in components.json resolves to a script file on disk.
 * - That file imports neither "cn" nor a "cn/" subpath such as "cn/engine".
 * - That file exports `cn`, or has an `export * from` that may export it.
 */
export function findLocalUtils(
  appDir: string,
  components?: ComponentsConfig,
): LocalUtils | null {
  let manifest: Manifest;
  try {
    manifest = readManifest(appDir);
  } catch {
    // Without a readable package.json, keep the cn setup.
    return null;
  }
  if (manifest.dependencies?.cn || manifest.devDependencies?.cn) return null;
  let config = components;
  if (!config) {
    const read = readComponentsConfig(appDir);
    if (!read.ok) return null;
    config = read.config;
  }
  const specifier = config.aliases.utils;
  const path = config.resolved.utils;
  if (!specifier || path === null) return null;

  const base = resolve(appDir, path);
  const candidates = /\.[cm]?[jt]sx?$/.test(base)
    ? [base]
    : SCRIPT_EXTENSIONS.map((extension) => base + extension);
  for (const file of candidates) {
    const source = readText(file);
    if (source === null) continue;
    if (importsCnPackage(source, file)) return null;
    const exports = collectExportedNames(file, appDir);
    if (exports.complete && !exports.names.has("cn")) return null;
    return { specifier, file, exports };
  }
  return null;
}

/** True for an import of "cn" or of a subpath such as "cn/engine". */
function importsCnPackage(source: string, fileName = "file.tsx"): boolean {
  if (!/["'`]cn(["'`]|\/)/.test(source)) return false;
  return importedModules(source, fileName).some(
    (name) => name === "cn" || name.startsWith("cn/"),
  );
}

export interface ExportedNames {
  /** Names of exported values and types. A default export is "default". */
  names: Set<string>;
  /**
   * False when the file has an `export * from` of a package or of a file that
   * cannot be read, or an `export =`. Then the file may export more names.
   */
  complete: boolean;
}

/**
 * Lists the names that a module exports: functions, classes, variables, types,
 * interfaces, enums, `export { ... }` and `export * as`. It follows `export *
 * from` into local files and tsconfig.json paths, and stops at a cycle.
 */
export function collectExportedNames(
  file: string,
  appDir?: string,
  seen = new Set<string>(),
): ExportedNames {
  const names = new Set<string>();
  const text = readText(file);
  if (text === null) return { names, complete: false };
  seen.add(file);
  let complete = true;

  const ts = loadTs();
  const source = parseSource(ts, text, file);
  const hasModifier = (node: Node, kind: TsMorph.ts.SyntaxKind) =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ??
      false);
  const bound = (name: TsMorph.ts.BindingName): string[] =>
    ts.isIdentifier(name)
      ? [name.text]
      : name.elements.flatMap((element) =>
          ts.isOmittedExpression(element) ? [] : bound(element.name),
        );

  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamespaceExport(clause)) {
        names.add(clause.name.text);
      } else if (clause) {
        for (const element of clause.elements) names.add(element.name.text);
      } else if (
        statement.moduleSpecifier &&
        ts.isStringLiteralLike(statement.moduleSpecifier)
      ) {
        const target = resolveLocalModule(
          file,
          statement.moduleSpecifier.text,
          appDir,
        );
        if (!target) {
          complete = false;
          continue;
        }
        if (seen.has(target)) continue;
        const nested = collectExportedNames(target, appDir, seen);
        if (!nested.complete) complete = false;
        // `export *` leaves out the default export.
        for (const name of nested.names) {
          if (name !== "default") names.add(name);
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) complete = false;
      else names.add("default");
      continue;
    }
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue;
    if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
      names.add("default");
    } else if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        for (const each of bound(name)) names.add(each);
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    ) {
      names.add(statement.name.text);
    }
  }
  return { names, complete };
}

/** The local file behind a relative or tsconfig.json path specifier. */
function resolveLocalModule(
  fromFile: string,
  specifier: string,
  appDir?: string,
): string | null {
  const path = specifier.startsWith(".")
    ? resolve(dirname(fromFile), specifier)
    : appDir
      ? resolveTsconfigAlias(appDir, specifier)
      : null;
  if (!path) return null;
  return (
    findImportedFile(path) ??
    [path, withoutScriptExtension(path)]
      .flatMap((base) => SCRIPT_EXTENSIONS.map((extension) => base + extension))
      .find((candidate) => existsSync(candidate)) ??
    null
  );
}

/**
 * Lists what a file imports from `from` that the helper does not export, so
 * that pointing `from` at the helper would break the file. A default import
 * needs a default export. A namespace import (`import * as x`) is listed as
 * "* as namespace", because its uses cannot be checked. A side-effect import,
 * `import()`, `require()` and `export * from` need no name.
 */
export function missingUtilsImports(
  source: string,
  fileName: string,
  exported: ExportedNames,
  from = "cn",
): string[] {
  if (!source.includes(from)) return [];
  const ts = loadTs();
  const file = parseSource(ts, source, fileName);
  const needed = new Set<string>();
  const isFrom = (specifier: Node | undefined) =>
    specifier !== undefined &&
    ts.isStringLiteralLike(specifier) &&
    specifier.text === from;

  const visit = (node: Node): void => {
    if (ts.isImportDeclaration(node) && isFrom(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) needed.add("default");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        needed.add(NAMESPACE_IMPORT);
      } else if (bindings) {
        for (const element of bindings.elements) {
          needed.add((element.propertyName ?? element.name).text);
        }
      }
    } else if (ts.isExportDeclaration(node) && isFrom(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          needed.add((element.propertyName ?? element.name).text);
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isFrom(node.argument.literal) &&
      node.qualifier
    ) {
      let left: TsMorph.ts.EntityName = node.qualifier;
      while (ts.isQualifiedName(left)) left = left.left;
      needed.add(left.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return [...needed].filter(
    (name) =>
      name === NAMESPACE_IMPORT ||
      (!exported.names.has(name) && (exported.complete || name === "default")),
  );
}

const NAMESPACE_IMPORT = "* as namespace";

/**
 * Describes the result of `missingUtilsImports` for a diagnostic. `problem`
 * follows the name of the file, as in "button.tsx imports ...".
 */
export function describeMissingUtilsImports(
  missing: readonly string[],
  helper: string,
): { problem: string; fix: string } {
  const names = missing.filter((name) => name !== NAMESPACE_IMPORT);
  const problems: string[] = [];
  const actions: string[] = [];
  if (names.length > 0) {
    const list = names.join(", ");
    problems.push(
      `imports ${list} from "cn". The project's cn helper ${helper} does not export ${names.length === 1 ? "it" : "them"}.`,
    );
    actions.push(`export ${list} from ${helper}`);
  }
  if (missing.includes(NAMESPACE_IMPORT)) {
    problems.push(
      `${names.length > 0 ? "It also imports" : "imports"} "cn" with import * as, and Design-Kit cannot check which names a namespace import uses.`,
    );
    actions.push("import each name from cn by name");
  }
  const action = actions.join(" and ");
  return {
    problem: problems.join(" "),
    fix: `${action.charAt(0).toUpperCase()}${action.slice(1)}, or install cn.`,
  };
}

/**
 * Replaces every module specifier that is exactly `from` with `to`: in imports,
 * re-exports, `import()`, `require()`, and mock calls. It reads the syntax tree,
 * so a comment or another string stays as it is.
 */
export function replaceModuleSpecifier(
  source: string,
  from: string,
  to: string,
): string {
  if (!source.includes(from)) return source;
  return applyTextEdits(
    source,
    moduleSpecifiers(source, "component.tsx")
      .filter(({ text }) => text === from)
      .map(({ start, end }) => ({ start, end, text: to })),
  );
}

export interface CnAlias {
  /** Source text of the `replacement` expression. */
  replacement: string;
  /** Value of the expression. Null when only running the config would show it. */
  path: string | null;
  /** Absolute path of the module. Null when no such file exists. */
  module: string | null;
  /** True when an earlier alias entry matches "cn" and shadows /^cn$/. */
  shadowed?: boolean;
  /** True when `resolve.alias` is an object literal with a `"cn"` key. */
  objectAlias?: boolean;
}

/**
 * Finds the entry of `resolve.alias` in a Vite or Vitest config whose `find` is
 * `/^cn$/`. It reads the syntax tree, so a comment or a string does not count.
 * Vite uses the first entry that matches, and so does this function.
 */
export function readCnAlias(file: string, text: string): CnAlias | null {
  const ts = loadTs();
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  const variables = new Map<string, Node>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList
      .declarations) {
      if (ts.isIdentifier(name) && initializer) {
        variables.set(name.text, initializer);
      }
    }
  }

  const isWrapper = (node: Node) =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node);
  /** Follows type assertions and top-level variables to the value they hold. */
  const valueOf = (start: Node): Node => {
    const seen = new Set<Node>();
    let node = start;
    while (!seen.has(node)) {
      seen.add(node);
      if (isWrapper(node)) {
        node = (node as TsMorph.ts.ParenthesizedExpression).expression;
      } else if (ts.isIdentifier(node)) {
        node = variables.get(node.text) ?? node;
      }
    }
    return node;
  };
  const readProperty = (object: Node, key: string): Node | undefined => {
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    for (const property of object.properties) {
      const { name } = property;
      if (!name || !("text" in name) || name.text !== key) continue;
      if (ts.isPropertyAssignment(property)) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property)) return name;
    }
    return undefined;
  };
  const findEntry = (
    list: Node,
    seen = new Set<Node>(),
  ): { entry: Node; shadowed: boolean; objectAlias?: boolean } | undefined => {
    const resolved = valueOf(list);
    if (seen.has(resolved)) return undefined;
    seen.add(resolved);

    if (ts.isObjectLiteralExpression(resolved)) {
      const cnProp = readProperty(resolved, "cn");
      if (cnProp) {
        return { entry: cnProp, shadowed: true, objectAlias: true };
      }
      return undefined;
    }

    if (!ts.isArrayLiteralExpression(resolved)) return undefined;
    for (const element of resolved.elements) {
      if (ts.isSpreadElement(element)) {
        const nested = findEntry(element.expression, seen);
        if (nested) return nested;
        continue;
      }
      const entry = valueOf(element);
      const find = readProperty(entry, "find");
      const pattern = find && valueOf(find);
      if (!pattern) continue;
      if (ts.isRegularExpressionLiteral(pattern)) {
        if (pattern.text === "/^cn$/") {
          return { entry, shadowed: false };
        }
        try {
          const match = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern.text);
          if (match && new RegExp(match[1]!, match[2]).test("cn")) {
            return { entry, shadowed: true };
          }
        } catch {
          // Ignore malformed regex literals.
        }
      } else if (ts.isStringLiteralLike(pattern) && pattern.text === "cn") {
        return { entry, shadowed: true };
      }
    }
    return undefined;
  };

  const exported = findDefaultExportExpr(ts, source);
  if (!exported) return null;

  const extractConfigs = (node: Node, seen = new Set<Node>()): Node[] => {
    const current = valueOf(node);
    if (seen.has(current)) return [];
    seen.add(current);
    if (ts.isObjectLiteralExpression(current)) return [current];
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (name === "defineConfig" && current.arguments[0]) {
        return extractConfigs(current.arguments[0], seen);
      }
      if (name === "mergeConfig") {
        return current.arguments.flatMap((arg) => extractConfigs(arg, seen));
      }
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (!ts.isBlock(current.body)) {
        return extractConfigs(current.body, seen);
      }
      const returned: Node[] = [];
      for (const stmt of current.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression) {
          returned.push(...extractConfigs(stmt.expression, seen));
        }
      }
      return returned;
    }
    return [];
  };

  const configs = extractConfigs(exported);
  let found:
    { entry: Node; shadowed: boolean; objectAlias?: boolean } | undefined;
  for (const configNode of configs) {
    const resolveOption = readProperty(configNode, "resolve");
    const alias =
      resolveOption && readProperty(valueOf(resolveOption), "alias");
    const result = alias && findEntry(alias);
    if (result) found = result;
  }
  if (!found) return null;

  if (found.shadowed) {
    return {
      replacement: found.entry.getText(source),
      path: null,
      module: null,
      shadowed: true,
      ...(found.objectAlias ? { objectAlias: true } : {}),
    };
  }

  const replacement = readProperty(found.entry, "replacement");
  const path = replacement
    ? evaluatePath(ts, file, valueOf, replacement)
    : null;
  // Vite also reads "/src/lib/cn.ts" as a path from the project root.
  const candidates =
    path === null || !isAbsolute(path)
      ? []
      : [path, ...(path.startsWith("/") ? [join(dirname(file), path)] : [])];
  return {
    replacement: replacement?.getText(source) ?? "undefined",
    path,
    module:
      candidates
        .map(resolveSourceFile)
        .find((candidate) => candidate !== null) ?? null,
    shadowed: false,
  };
}

function findDefaultExportExpr(
  ts: Ts,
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

/**
 * Computes the path expressions that Vite configs use, without running the
 * config. Returns null for any other expression.
 */
function evaluatePath(
  ts: Ts,
  file: string,
  valueOf: (node: Node) => Node,
  start: Node,
): string | null {
  const evaluate = (expression: Node, depth: number): string | null => {
    if (depth > 20) return null;
    const evaluateAll = (nodes: readonly Node[] = []): string[] | null => {
      const values = nodes.map((node) => evaluate(node, depth + 1));
      return values.includes(null) ? null : (values as string[]);
    };
    const node = valueOf(expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      const values = evaluateAll(
        node.templateSpans.map((span) => span.expression),
      );
      return (
        values &&
        node.head.text +
          values
            .map((value, i) => value + node.templateSpans[i]!.literal.text)
            .join("")
      );
    }
    if (ts.isIdentifier(node)) {
      if (node.text === "__dirname") return dirname(file);
      return node.text === "__filename" ? file : null;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (ts.isMetaProperty(node.expression)) {
        if (name === "dirname") return dirname(file);
        if (name === "filename") return file;
        return name === "url" ? pathToFileURL(file).href : null;
      }
      const target = valueOf(node.expression);
      const url = ts.isNewExpression(target)
        ? evaluate(target, depth + 1)
        : null;
      return url && name === "pathname" ? fileURLToPath(url) : null;
    }
    if (ts.isNewExpression(node)) {
      const values = evaluateAll(node.arguments);
      if (node.expression.getText() !== "URL" || !values?.[0]) return null;
      return URL.canParse(values[0], values[1])
        ? new URL(values[0], values[1]).href
        : null;
    }
    if (!ts.isCallExpression(node)) return null;
    const callee = node.expression.getText();
    if (callee === "process.cwd") return dirname(file);
    const values = evaluateAll(node.arguments);
    if (!values) return null;
    switch (callee.replace(/^(path|url)(\.posix)?\./, "")) {
      case "resolve":
        return resolve(dirname(file), ...values);
      case "join":
        return join(...values);
      case "normalizePath":
        return values[0] ?? null;
      case "dirname":
        return values[0] === undefined ? null : dirname(values[0]);
      case "fileURLToPath":
        return values[0]?.startsWith("file:") ? fileURLToPath(values[0]) : null;
      default:
        return null;
    }
  };
  return evaluate(start, 0);
}

export function emptyResult(command: CommandName): CommandResult {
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

/** Result of a command that stopped on one error. */
export function failedResult(
  result: CommandResult,
  exitCode: 1 | 2 | 3 | 4,
  diagnostic: Omit<Diagnostic, "severity">,
): CommandResult {
  result.diagnostics.push({ severity: "error", ...diagnostic });
  return { ...result, ok: false, exitCode };
}

/** Folders where agents look for project skills. */
const SKILL_FOLDERS = [".agents/skills", ".claude/skills"] as const;

export interface SkillShim {
  /** Relative to the app directory, with forward slashes. */
  path: string;
  /** File in templates/. */
  template: "skill-shim.md" | "prototype-skill-shim.md";
  skill: "design-system" | "design-prototype";
  /** The `design-system` shim in the same agent folder. */
  designSystemPath: string;
}

/** Every skill shim that `init` writes, in the order it writes them. */
export const SKILL_SHIMS: readonly SkillShim[] = (
  [
    ["design-system", "skill-shim.md"],
    ["design-prototype", "prototype-skill-shim.md"],
  ] as const
).flatMap(([skill, template]) =>
  SKILL_FOLDERS.map((folder) => ({
    path: `${folder}/${skill}/SKILL.md`,
    template,
    skill,
    designSystemPath: `${folder}/design-system/SKILL.md`,
  })),
);

export const SKILL_SHIM_FILES: readonly string[] = SKILL_SHIMS.map(
  ({ path }) => path,
);

const REACT_ENTRY = "@devdogsuga/design-kit/storybook";
const BASE_ENTRY = "@devdogsuga/design-kit/storybook/base";
const STORYBOOK_THEME_IMPORT = "../src/styles/app.css";

/**
 * The framework package of an app whose Storybook is not for React with Vite.
 * Null for that one, which `REACT_ENTRY` loads itself, and without Storybook.
 */
export function otherFramework(appDir: string): string | null {
  const framework = findStorybookFramework(appDir);
  return framework === REACT_VITE ? null : framework;
}

const withEntry = (framework: string | null, content: string): string =>
  framework === null
    ? content
    : replaceOnce(content, `"${REACT_ENTRY}"`, `"${BASE_ENTRY}"`);

export interface RenderedTemplate {
  /** Relative to the app directory, with forward slashes. */
  path: string;
  content: string;
}

/**
 * Renders the generated files that `update` keeps in sync. Foundations.mdx and
 * contrast.ts are not in the list, because the project owns them after `init`.
 * A config from 0.1.0 has no `colorSchemes`, and then the theme CSS decides.
 */
export function renderManagedTemplates(
  appDir: string,
  config: Pick<DesignKitConfig, "paths" | "colorSchemes" | "disableTelemetry">,
  packageManager: PackageManager = detectPackageManager(appDir),
): RenderedTemplate[] {
  const { paths } = config;
  const runner = localExecPrefix(packageManager, {
    yarnClassic: packageManager === "yarn" && isYarnClassic(appDir),
  });
  const colorSchemes =
    config.colorSchemes ?? detectColorSchemes(appDir, paths.theme);
  const framework = otherFramework(appDir);
  return [
    {
      path: ".storybook/main.ts",
      content: withEntry(
        framework,
        renderMain(
          paths,
          colorSchemes,
          config.disableTelemetry === true,
          framework,
        ),
      ),
    },
    {
      path: ".storybook/preview.ts",
      content: renderPreview(appDir, paths, colorSchemes, framework),
    },
    {
      path: ".storybook/manager.ts",
      content: withEntry(framework, readTemplate("storybook/manager.ts")),
    },
    {
      path: posix.join(paths.foundations, "design-kit.test.ts"),
      // `cssFiles` starts at `rootDir`, so the path stays as it is.
      content: replaceOnce(
        readTemplate("design-kit.test.ts"),
        '"src/styles/app.css"',
        JSON.stringify(paths.theme),
      ),
    },
    ...SKILL_SHIMS.map(({ path, template }) => ({
      path,
      content: renderSkillCommands(readTemplate(template), runner),
    })),
  ];
}

export function detectColorSchemes(
  appDir: string,
  theme: string,
): ColorScheme[] {
  return readDarkSwitch(appDir, theme) ? [...COLOR_SCHEMES] : ["light"];
}

function readDarkSwitch(appDir: string, theme: string): DarkSwitch | null {
  try {
    return readThemeInfo(appDir, theme).darkSwitch;
  } catch {
    // `init` and `doctor` report a theme file that cannot be parsed.
    return null;
  }
}

/** Only an app with both schemes needs `@storybook/addon-themes`. */
export function hasThemeSwitcher(
  colorSchemes: readonly ColorScheme[],
): boolean {
  return colorSchemes.includes("light") && colorSchemes.includes("dark");
}

function isDarkOnly(colorSchemes: readonly ColorScheme[]): boolean {
  return colorSchemes.length === 1 && colorSchemes[0] === "dark";
}

function renderMain(
  paths: DesignKitPaths,
  colorSchemes: readonly ColorScheme[],
  disableTelemetry: boolean,
  framework: string | null,
): string {
  const template = readTemplate("storybook/main.ts");
  // The files for light alone and for both schemes are the same as in 0.1.0.
  const option = isDarkOnly(colorSchemes)
    ? 'colorSchemes: ["dark"]'
    : `hasDarkMode: ${hasThemeSwitcher(colorSchemes)}`;
  const folders = foldersOutsideSrc(paths);
  if (folders.length === 0 && !disableTelemetry && framework === null) {
    return replaceOnce(template, "hasDarkMode: true", option);
  }
  const stories = ["src", ...folders].flatMap((folder) => [
    `../${folder}/**/*.mdx`,
    `../${folder}/**/*.stories.@(ts|tsx)`,
  ]);
  // One line with both options is longer than 80 columns, so Prettier would
  // split it.
  const lines = [
    ...(framework === null
      ? []
      : [`  framework: ${JSON.stringify(framework)},\n`]),
    `  ${option},\n`,
    ...(disableTelemetry ? ["  disableTelemetry: true,\n"] : []),
    ...(folders.length > 0
      ? [
          `  stories: [\n${stories.map((glob) => `    ${JSON.stringify(glob)},\n`).join("")}  ],\n`,
        ]
      : []),
  ];
  return replaceOnce(
    template,
    "{ hasDarkMode: true }",
    `{\n${lines.join("")}}`,
  );
}

/** Configured folders that the default `src` globs miss. */
export function foldersOutsideSrc(paths: DesignKitPaths): string[] {
  const { draft, ui, components, routes, foundations } = paths;
  const folders = [draft, ui, components, routes, foundations].map(
    normalizePath,
  );
  const isInside = (folder: string, parent: string) =>
    folder === parent || folder.startsWith(`${parent}/`);
  return [...new Set(folders)].filter(
    (folder, _, all) =>
      !isInside(folder, "src") &&
      !all.some((other) => other !== folder && isInside(folder, other)),
  );
}

const CLASS_DECORATOR = `withThemeByClassName({
      themes: { light: "", dark: "dark" },
      defaultTheme: "light",
    })`;

/**
 * The decorator sets what the rules of the dark theme read. Without such rules,
 * and for a selector that no decorator can set, it sets the class `dark`, and
 * `checkDarkTheme` says so.
 */
function renderSwitcher(template: string, darkSwitch: DarkSwitch | null) {
  switch (darkSwitch?.kind) {
    case "class":
      return replaceOnce(
        template,
        'dark: "dark"',
        `dark: ${JSON.stringify(darkSwitch.name)}`,
      );
    case "attribute": {
      // The decorator sets the attribute for the light theme too, and the rules
      // of the dark theme must not match that value.
      const light = darkSwitch.value === "light" ? "default" : "light";
      const decorator = `withThemeByDataAttribute({
      themes: { light: ${JSON.stringify(light)}, dark: ${JSON.stringify(darkSwitch.value)} },
      defaultTheme: "light",
      attributeName: ${JSON.stringify(darkSwitch.name)},
    })`;
      return replaceOnce(
        replaceOnce(template, CLASS_DECORATOR, decorator),
        "{ withThemeByClassName }",
        "{ withThemeByDataAttribute }",
      );
    }
    default:
      return template;
  }
}

function renderPreview(
  appDir: string,
  paths: DesignKitPaths,
  colorSchemes: readonly ColorScheme[],
  framework: string | null,
): string {
  const theme = relativeImport(".storybook", paths.theme);
  if (hasThemeSwitcher(colorSchemes)) {
    const template = readTemplate("storybook/preview.ts");
    return renderSwitcher(
      replaceOnce(
        // Storybook itself adds the preview part of an addon that main.ts lists.
        // Only the preview for React needs it as an option.
        framework === null
          ? template
          : replaceOnce(
              replaceOnce(
                withEntry(framework, template),
                "import addonThemes, {",
                "import {",
              ),
              "  addons: [addonThemes()],\n",
              "",
            ),
        STORYBOOK_THEME_IMPORT,
        theme,
      ),
      readDarkSwitch(appDir, paths.theme),
    );
  }
  // This file must not import @storybook/addon-themes, because init does not
  // install it for a single scheme.
  return `import { createStorybookPreview } from "${framework === null ? REACT_ENTRY : BASE_ENTRY}";

import ${JSON.stringify(theme)};

export default createStorybookPreview(${isDarkOnly(colorSchemes) ? '{ colorSchemes: ["dark"] }' : ""});
`;
}

/** Relative module path from a folder to a file, both relative to the app. */
export function relativeImport(fromFolder: string, file: string): string {
  const path = posix.relative(
    posix.join("/app/root", fromFolder),
    posix.join("/app/root", file),
  );
  return path.startsWith("../") ? path : `./${path}`;
}

/** Replaces text that a template must contain exactly once. */
export function replaceOnce(
  text: string,
  search: string,
  replacement: string,
): string {
  const parts = text.split(search);
  if (parts.length !== 2) {
    throw new Error(`A Design-Kit template must contain ${search} once.`);
  }
  return parts.join(replacement);
}

let kitRoot: string | undefined;

/** Reads a file from templates/ in the installed package. */
export function readTemplate(name: string): string {
  if (!kitRoot) {
    // The depth of this module differs between src/cli/ and dist/.
    kitRoot = dirname(fileURLToPath(import.meta.url));
    while (!existsSync(join(kitRoot, "templates", "skill-shim.md"))) {
      const parent = dirname(kitRoot);
      if (parent === kitRoot) {
        kitRoot = undefined;
        throw new Error("Cannot find the templates of @devdogsuga/design-kit.");
      }
      kitRoot = parent;
    }
  }
  return readFileSync(join(kitRoot, "templates", name), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
}

export interface ThemeInfo {
  /** Null when the theme has no dark one that the contrast test measures. */
  darkSwitch: DarkSwitch | null;
  /** Names that the default `cn` tables do not know. */
  customNames: { text: string[]; spacing: string[] };
}

const STOCK_TEXT = /^(xs|sm|base|lg|xl|[2-9]xl)$/;
/**
 * Tailwind computes `p-18` from `--spacing`, so the default `cn` tables accept
 * every number and "px". The scale has no names such as "lg".
 */
const STOCK_SPACING = /^(px|\d+(\.\d+)?)$/;

/**
 * Reads the theme file and every file that it imports with `@import`. Returns
 * an empty theme for a missing file. Throws when the CSS is invalid.
 */
export function readThemeInfo(appDir: string, theme: string): ThemeInfo {
  if (readText(join(appDir, theme)) === null) {
    return { darkSwitch: null, customNames: { text: [], spacing: [] } };
  }
  const css = readThemeCssFiles([theme], appDir);
  const { scales } = parseTheme(css);
  const customNames = (scale: "text" | "spacing", stock: RegExp) =>
    scales
      .filter((token) => token.scale === scale && token.name !== "")
      // CSS writes the dot of `--spacing-1\.5` with a backslash.
      .map(({ name }) => name.replaceAll("\\", ""))
      .filter((name) => !stock.test(name));
  return {
    // A review of an app without `colorSchemes` also depends on the answer.
    darkSwitch: findDarkSwitch(css),
    customNames: {
      text: customNames("text", STOCK_TEXT),
      spacing: customNames("spacing", STOCK_SPACING),
    },
  };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Git on Windows may check a file out with CRLF, which is not an edit. */
export function hasHash(text: string, hash: string): boolean {
  return (
    sha256(text) === hash || sha256(text.replaceAll("\r\n", "\n")) === hash
  );
}

export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      return null;
    }
    throw error;
  }
}

export interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  imports?: Record<string, unknown>;
}

/** Reads package.json in the app directory. Returns {} when it is missing. */
export function readManifest(appDir: string): Manifest {
  return JSON.parse(readText(join(appDir, "package.json")) ?? "{}") as Manifest;
}

/** Finds `<stem>.ts` or the same file with another script extension. */
export function findConfigFile(appDir: string, stem: string): string | null {
  return (
    ["ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx"]
      .map((extension) => `${stem}.${extension}`)
      .find((file) => existsSync(join(appDir, file))) ?? null
  );
}

/** Lists files below a folder in a stable order, relative to the folder. */
function listFiles(folder: string, prefix = ""): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      if (entry.name === "node_modules") return [];
      const path = `${prefix}${entry.name}`;
      return entry.isDirectory()
        ? listFiles(join(folder, entry.name), `${path}/`)
        : [path];
    });
}

export function normalizePath(path: string): string {
  return posix
    .normalize(path.replaceAll("\\", "/"))
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}

export function toAppPath(appDir: string, file: string): string {
  return relative(appDir, file).replaceAll("\\", "/");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface CommandOutput {
  /** 127 when the command could not start. */
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunCommandFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    /** Also copy the child's output to stderr while it runs. */
    echo?: boolean;
    /** Stops the child, and all that it started, after this many milliseconds. */
    timeout?: number;
  },
) => Promise<CommandOutput>;

/**
 * Runs a command with stdin closed. The child never writes to this process's
 * stdout, which holds only the command result.
 *
 * With a time limit the child leads its own process group. `pnpm dlx` starts
 * another process that keeps the output open after pnpm itself has ended.
 * Ctrl+C does not reach that group, so this passes the signal on.
 */
export const runCommand: RunCommandFn = (
  command,
  args,
  { cwd, echo, timeout },
) =>
  new Promise((done) => {
    const child = spawn(command, [...args], {
      cwd,
      detached: timeout !== undefined && process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = new Promise<string>((close) => {
      child.on("close", () => close("closed"));
    });
    let stdout = "";
    let stderr = "";
    const release =
      timeout === undefined
        ? () => {}
        : limitTime(child, closed, timeout, () => {
            stderr += `\nIt did not end in ${timeout / 1000} seconds.`;
          });
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      if (echo) process.stderr.write(text);
    });
    child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
      if (echo) process.stderr.write(text);
    });
    child.on("error", (error) => {
      release();
      done({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      release();
      done({ exitCode: code ?? 1, stdout, stderr });
    });
  });

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Returns a function that lifts the limit. */
function limitTime(
  child: ChildProcess,
  closed: Promise<string>,
  timeout: number,
  onTimeout: () => void,
): () => void {
  const timer = setTimeout(() => {
    onTimeout();
    void stopTree(child, closed);
  }, timeout);
  const onSignal = (signal: NodeJS.Signals) => {
    release();
    void stopTree(child, closed).then(() => {
      // Without another listener the signal ends this process, as it would have.
      if (process.listenerCount(signal) === 0)
        process.kill(process.pid, signal);
    });
  };
  const release = () => {
    clearTimeout(timer);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  return release;
}

export function combinedOutput({ stdout, stderr }: CommandOutput): string {
  return [stdout, stderr]
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n");
}

interface CommandLine {
  command: string;
  args: string[];
}

/**
 * Command line for a tool that the project installed. It starts the file in
 * node_modules/.bin, because a package script named "storybook" would win over
 * the tool in some managers. The fallback never installs packages. By default,
 * `pnpm exec` installs them when node_modules is missing or out of date.
 */
export function localCommand(
  appDir: string,
  tool: string,
  args: readonly string[],
): CommandLine {
  const file = findInstalledTool(appDir, tool);
  if (file !== null) return { command: file, args: [...args] };
  // Yarn Plug'n'Play has no node_modules folder.
  const runner = {
    npm: ["npx", "--no", "--"],
    pnpm: ["pnpm", "--config.verify-deps-before-run=false", "exec"],
    yarn: isYarnClassic(appDir)
      ? ["yarn", "--silent", "exec", "--"]
      : ["yarn", "exec"],
    bun: ["bun", "x", "--no-install"],
  }[detectPackageManager(appDir)];
  return { command: runner[0]!, args: [...runner.slice(1), tool, ...args] };
}

/** The file of a tool in the nearest node_modules/.bin that has it. */
function findInstalledTool(appDir: string, tool: string): string | null {
  const candidates =
    process.platform === "win32" ? [`${tool}.cmd`, tool] : [tool];
  for (const folder of foldersUpFrom(appDir)) {
    for (const candidate of candidates) {
      const file = join(folder, "node_modules", ".bin", candidate);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** With Yarn Plug'n'Play, only Yarn knows, so the answer is true. */
function isInstalled(appDir: string, tool: string): boolean {
  return (
    findInstalledTool(appDir, tool) !== null ||
    foldersUpFrom(appDir).some((folder) => existsSync(join(folder, ".pnp.cjs")))
  );
}

/** The folder and each one that it is in. */
function foldersUpFrom(path: string): string[] {
  const folder = resolve(path);
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...foldersUpFrom(parent)];
}

/** Command line that downloads a pinned package and runs it once. */
export function downloadCommand(
  appDir: string,
  packageManager: PackageManager,
  spec: string,
  args: readonly string[],
): CommandLine {
  const runner = {
    npm: ["npx", "--yes"],
    pnpm: ["pnpm", "dlx"],
    // Yarn 1 has no dlx command.
    yarn: isYarnClassic(appDir) ? ["npx", "--yes"] : ["yarn", "dlx"],
    bun: ["bunx"],
  }[packageManager];
  return { command: runner[0]!, args: [...runner.slice(1), spec, ...args] };
}
