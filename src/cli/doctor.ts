import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import spawn from "cross-spawn";
import type * as TsMorph from "ts-morph";
import type * as Vite from "vite";
import type {
  CommandName,
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  DesignKitConfigError,
  type DesignKitPaths,
  readDesignKitConfig,
} from "../core/config";
import {
  detectPackageManager,
  type PackageManager,
  readComponentsConfig,
  resolveTsconfigAlias,
} from "../core/paths";
import { kitDriftNotice } from "../core/version";
import { parseTheme } from "../theme/parse";
import { checkStoryCoverage } from "../vitest/story-coverage";

export interface DoctorOptions extends SharedCliOptions {
  /** Also exit 1 when only warnings exist. */
  strict: boolean;
  skipStorybook: boolean;
}

/** Side effects of a command. Tests replace them. */
export interface DoctorDeps {
  run?: RunCommandFn;
}

/**
 * Runs every check and writes nothing. The exit code is 1 when a check reports
 * an error, and also when `strict` is set and a check reports a warning.
 */
export async function runDoctor(
  options: DoctorOptions,
  deps: DoctorDeps = {},
): Promise<CommandResult> {
  const result = emptyResult("doctor");
  const { diagnostics } = result;
  const appDir = resolve(options.cwd);
  const run = deps.run ?? runCommand;

  const config = checkConfig(appDir, diagnostics);
  if (config) {
    checkKitVersion(appDir, config, diagnostics);
    checkComponentsJson(appDir, config, diagnostics);
    if (!options.skipStorybook) {
      await checkStorybookDoctor(appDir, run, diagnostics);
    }
    checkStorybookFiles(appDir, config, diagnostics);
    await checkEslint(appDir, config, run, diagnostics);
    checkStories(appDir, config, diagnostics);
    checkCnInstalled(appDir, config, diagnostics);
    await checkCnTheme(appDir, config, diagnostics);
    checkSkillShims(appDir, diagnostics);
  }

  const failed = diagnostics.some(
    ({ severity }) => severity === "error" || options.strict,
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
  diagnostics: Diagnostic[],
): void {
  const report = (message: string, file: string) =>
    diagnostics.push({
      id: "kit.update-available",
      severity: "warning",
      message,
      file,
      fix: "npx --no design-kit update",
    });

  // DESIGN_KIT_NO_UPDATE_CHECK hides notices, not the results of a check that
  // the user asked for.
  const notice = kitDriftNotice(config.kitVersion);
  if (notice) report(notice, CONFIG_FILE_NAME);

  for (const template of renderManagedTemplates(appDir, config)) {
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
    invalid(components.message);
    return;
  }
  const { aliases, resolved, isRadixBase, style } = components.config;
  if (resolved.ui === null) {
    invalid(
      `No compilerOptions.paths entry in tsconfig.json matches the ui alias "${aliases.ui}".`,
    );
  } else if (normalizePath(resolved.ui) !== normalizePath(config.paths.ui)) {
    invalid(
      `The ui alias "${aliases.ui}" resolves to ${resolved.ui}, but paths.ui in design-kit.json is ${config.paths.ui}.`,
    );
  }
  if (!isRadixBase) {
    diagnostics.push({
      id: "components.base",
      severity: "warning",
      message: `The shadcn style "${style}" is not based on Radix, so "add" writes the fallback story instead of a registry story.`,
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
  if (config.framework === "vinext") {
    const main = findConfigFile(appDir, ".storybook/main");
    const text = main === null ? null : readText(join(appDir, main));
    if (
      !text ||
      !/\b(createStorybookMain|createStorybookViteConfig)\b/.test(text)
    ) {
      diagnostics.push({
        id: "storybook.vinext-filter",
        severity: "error",
        message:
          "Storybook cannot build with the vinext plugins. Use createStorybookMain or createStorybookViteConfig from @devdogsuga/design-kit/storybook.",
        file: main ?? ".storybook/main.ts",
      });
    }
  }

  const manager = findConfigFile(appDir, ".storybook/manager");
  const text = manager === null ? null : readText(join(appDir, manager));
  if (!text || !/\b(registerTagBadges|tagBadgeConfig)\b/.test(text)) {
    diagnostics.push({
      id: "storybook.badges",
      severity: "warning",
      message:
        "The Storybook sidebar shows no status badges. Call registerTagBadges() from @devdogsuga/design-kit/storybook.",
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
  const report = (message: string) =>
    diagnostics.push({
      id: "eslint.preset-missing",
      severity: "error",
      message,
      file: findConfigFile(appDir, "eslint.config") ?? undefined,
      fix: 'Add ...designKit({ rootDir: import.meta.dirname }) from "@devdogsuga/design-kit/eslint" to the ESLint config.',
    });

  const { command, args } = localCommand(appDir, "eslint", [
    "--print-config",
    file,
  ]);
  const output = await run(command, args, { cwd: appDir });
  if (output.exitCode !== 0) {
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

  const elements = computed.settings?.["boundaries/elements"];
  const patterns = new Map(
    (Array.isArray(elements) ? (elements as unknown[]) : []).flatMap(
      (element) => {
        const { type, pattern } = (element ?? {}) as Record<string, unknown>;
        return typeof type === "string" && typeof pattern === "string"
          ? [[type, normalizePath(pattern)] as const]
          : [];
      },
    ),
  );
  const mismatches = boundaryElements(config.paths).flatMap(
    ([type, expected]) => {
      const found = patterns.get(type);
      return found === normalizePath(expected)
        ? []
        : [
            `"${type}" is ${found ?? "missing"}, but design-kit.json has ${expected}`,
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
      message: `storyCoverage.exclude lists ${count} ${count === 1 ? "component" : "components"} without a story.`,
      file: CONFIG_FILE_NAME,
    });
  }
}

function checkCnInstalled(
  appDir: string,
  config: DesignKitConfig,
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
  for (const file of files) {
    if (!importsCn(readText(join(appDir, file)) ?? "")) continue;
    diagnostics.push({
      id: "cn.missing",
      severity: "error",
      message: 'The file imports "cn", but package.json does not list it.',
      file,
      fix: "npx --no design-kit init",
    });
  }
}

function importsCn(source: string): boolean {
  // Loading ts-morph is slow, and most files fail this test.
  if (!/["']cn["']/.test(source)) return false;
  const { ts } = createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.some(({ fileName }) => fileName === "cn");
}

async function checkCnTheme(
  appDir: string,
  config: DesignKitConfig,
  diagnostics: Diagnostic[],
): Promise<void> {
  const report = (message: string, file: string) =>
    diagnostics.push({
      id: "cn.custom-theme",
      severity: "error",
      message,
      file,
      fix: "npx --no design-kit init --custom-tokens on",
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
  const names = [
    ...text.map((name) => `--text-${name}`),
    ...spacing.map((name) => `--spacing-${name}`),
  ].join(", ");

  const module = resolveSourceFile(resolveTsconfigAlias(appDir, "cn"));
  if (!module) {
    report(
      `The theme declares ${names}. tsconfig.json has no "cn" path that points at a local module, so "cn" drops classes that use those names.`,
      "tsconfig.json",
    );
    return;
  }
  const viteConfig = findConfigFile(appDir, "vite.config");
  const viteText =
    viteConfig === null ? null : readText(join(appDir, viteConfig));
  if (!viteText?.includes("/^cn$/")) {
    report(
      `The theme declares ${names}. The Vite config has no /^cn$/ alias, so "cn" drops classes that use those names.`,
      viteConfig ?? "vite.config.ts",
    );
    return;
  }

  const cn = await loadCn(appDir, module);
  if (!cn) return;
  const dropped = text.filter((name) => {
    const classes = new Set(cn(`text-${name} text-white`).split(/\s+/));
    return !classes.has(`text-${name}`) || !classes.has("text-white");
  });
  if (dropped.length > 0) {
    report(
      `cn("text-${dropped[0]} text-white") drops a class. Run the cn:build script. Affected names: ${dropped.map((name) => `--text-${name}`).join(", ")}.`,
      toAppPath(appDir, module),
    );
  }
}

type Cn = (classes: string) => string;

/**
 * Loads `cn` from a local module with the app's Vite. Returns null when that
 * fails, for example before the first `cn build` writes the tables.
 */
async function loadCn(appDir: string, module: string): Promise<Cn | null> {
  try {
    const entry = createRequire(join(appDir, "package.json")).resolve("vite");
    const { runnerImport } = (await import(
      pathToFileURL(entry).href
    )) as typeof Vite;
    // Without configFile: false, Vite would run the app's plugins, and some of
    // them write files.
    const loaded = await runnerImport<{ cn?: unknown }>(module, {
      root: appDir,
      configFile: false,
      logLevel: "silent",
    });
    const { cn } = loaded.module;
    if (typeof cn !== "function") return null;
    cn("text-white");
    return cn as Cn;
  } catch {
    return null;
  }
}

function resolveSourceFile(path: string | null): string | null {
  if (path === null) return null;
  const candidates = [
    path,
    ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"].map(
      (suffix) => path + suffix,
    ),
  ];
  return (
    candidates.find(
      (candidate) =>
        /\.[cm]?[jt]sx?$/.test(candidate) && readText(candidate) !== null,
    ) ?? null
  );
}

function checkSkillShims(appDir: string, diagnostics: Diagnostic[]): void {
  const expected = frontmatter(readTemplate("skill-shim.md"));
  for (const file of SKILL_SHIM_FILES) {
    const text = readText(join(appDir, file));
    if (text === null || frontmatter(text) === expected) continue;
    diagnostics.push({
      id: "skill.outdated",
      severity: "warning",
      message:
        "The frontmatter of the skill differs from the installed Design-Kit.",
      file,
      fix: "npx --no design-kit update",
    });
  }
}

function frontmatter(text: string): string | null {
  return (
    /^---\n([^]*?)\n---(\n|$)/.exec(text.replaceAll("\r\n", "\n"))?.[1] ?? null
  );
}

// The rest of this file is shared with init.ts and update.ts.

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

export const SKILL_SHIM_FILES: readonly string[] = [
  ".agents/skills/design-system/SKILL.md",
  ".claude/skills/design-system/SKILL.md",
];

const STORYBOOK_THEME_IMPORT = "../src/styles/app.css";

export interface RenderedTemplate {
  /** Relative to the app directory, with forward slashes. */
  path: string;
  content: string;
}

/**
 * Renders the generated files that `update` keeps in sync. Foundations.mdx and
 * contrast.ts are not in the list, because the project owns them after `init`.
 */
export function renderManagedTemplates(
  appDir: string,
  config: Pick<DesignKitConfig, "paths">,
): RenderedTemplate[] {
  const { paths } = config;
  let hasDarkMode = false;
  try {
    ({ hasDarkMode } = readThemeInfo(appDir, paths.theme));
  } catch {
    // doctor reports a theme file that cannot be parsed.
  }
  return [
    { path: ".storybook/main.ts", content: renderMain(paths, hasDarkMode) },
    {
      path: ".storybook/preview.ts",
      content: renderPreview(paths, hasDarkMode),
    },
    {
      path: ".storybook/manager.ts",
      content: readTemplate("storybook/manager.ts"),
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
    ...SKILL_SHIM_FILES.map((path) => ({
      path,
      content: readTemplate("skill-shim.md"),
    })),
  ];
}

function renderMain(paths: DesignKitPaths, hasDarkMode: boolean): string {
  const template = readTemplate("storybook/main.ts");
  const folders = foldersOutsideSrc(paths);
  if (folders.length === 0) {
    return hasDarkMode
      ? template
      : replaceOnce(template, "hasDarkMode: true", "hasDarkMode: false");
  }
  const stories = ["src", ...folders].flatMap((folder) => [
    `../${folder}/**/*.mdx`,
    `../${folder}/**/*.stories.@(ts|tsx)`,
  ]);
  return replaceOnce(
    template,
    "{ hasDarkMode: true }",
    `{\n  hasDarkMode: ${hasDarkMode},\n  stories: [\n${stories.map((glob) => `    ${JSON.stringify(glob)},\n`).join("")}  ],\n}`,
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

function renderPreview(paths: DesignKitPaths, hasDarkMode: boolean): string {
  const theme = relativeImport(".storybook", paths.theme);
  if (hasDarkMode) {
    return replaceOnce(
      readTemplate("storybook/preview.ts"),
      STORYBOOK_THEME_IMPORT,
      theme,
    );
  }
  // This file must not import @storybook/addon-themes, because init does not
  // install it for a single theme.
  return `import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";

import ${JSON.stringify(theme)};

export default createStorybookPreview();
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
  hasDarkMode: boolean;
  /** Names that the default `cn` tables do not know. */
  customNames: { text: string[]; spacing: string[] };
}

const STOCK_SIZE = /^(xs|sm|base|lg|xl|[2-9]xl)$/;

/** Returns an empty theme for a missing file. Throws when the CSS is invalid. */
export function readThemeInfo(appDir: string, theme: string): ThemeInfo {
  const css = readText(join(appDir, theme));
  if (css === null) {
    return { hasDarkMode: false, customNames: { text: [], spacing: [] } };
  }
  const { scopes, scales } = parseTheme(css);
  const customNames = (scale: "text" | "spacing") =>
    scales
      .filter(
        (token) =>
          token.scale === scale &&
          token.name !== "" &&
          !STOCK_SIZE.test(token.name),
      )
      .map(({ name }) => name);
  return {
    hasDarkMode: "dark" in scopes,
    customNames: { text: customNames("text"), spacing: customNames("spacing") },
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
  },
) => Promise<CommandOutput>;

/**
 * Runs a command with stdin closed. The child never writes to this process's
 * stdout, which holds only the command result.
 */
export const runCommand: RunCommandFn = (command, args, { cwd, echo }) =>
  new Promise((done) => {
    const child = spawn(command, [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      if (echo) process.stderr.write(text);
    });
    child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
      if (echo) process.stderr.write(text);
    });
    child.on("error", (error) =>
      done({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` }),
    );
    child.on("close", (code) => done({ exitCode: code ?? 1, stdout, stderr }));
  });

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
  const candidates =
    process.platform === "win32" ? [`${tool}.cmd`, tool] : [tool];
  for (let folder = resolve(appDir); ; folder = dirname(folder)) {
    for (const candidate of candidates) {
      const file = join(folder, "node_modules", ".bin", candidate);
      if (existsSync(file)) return { command: file, args: [...args] };
    }
    if (dirname(folder) === folder) break;
  }
  // Yarn Plug'n'Play has no node_modules folder.
  const runner = {
    npm: ["npx", "--no", "--"],
    pnpm: ["pnpm", "--config.verify-deps-before-run=false", "exec"],
    yarn: ["yarn", "exec"],
    bun: ["bun", "x", "--no-install"],
  }[detectPackageManager(appDir)];
  return { command: runner[0]!, args: [...runner.slice(1), tool, ...args] };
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

function isYarnClassic(appDir: string): boolean {
  for (let folder = resolve(appDir); ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".yarnrc.yml"))) return false;
    const manifest = readText(join(folder, "package.json"));
    const major = /"packageManager"\s*:\s*"yarn@(\d+)/.exec(manifest ?? "");
    if (major) return major[1] === "1";
    if (dirname(folder) === folder) return true;
  }
}
