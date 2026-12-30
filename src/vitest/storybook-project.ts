import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as BrowserPlaywright from "@vitest/browser-playwright";
import { formatDesignKitCommand } from "../core/paths";
import { findExtendedViteConfig } from "../core/storybook-framework";
import { toViteAlias } from "../storybook/vite";
import {
  storybookOptionsOf,
  storyRunPlugin,
  testOptionsOf,
} from "./story-reporter";
import { readStoryRun, STORY_RUN_VARIABLE } from "./story-run";

/**
 * UI runtime packages that shadcn components commonly import. Pre-bundling the
 * ones the app declares stops Vite from reloading the browser mid-run when a
 * newly added story imports one for the first time.
 */
const COMPONENT_PACKAGES = [
  "radix-ui",
  "class-variance-authority",
  "lucide-react",
  "@phosphor-icons/react",
  "cmdk",
  "sonner",
  "vaul",
  "embla-carousel-react",
  "react-day-picker",
  "input-otp",
  "recharts",
  "react-resizable-panels",
  "cn",
] as const;

export interface StorybookTestProjectOptions {
  rootDir: string;
  configDir?: string;
  alias?: Record<string, string>;
  plugins?: unknown[];
  /** Chromium command-line flags, such as `--force-device-scale-factor=1.25`. */
  launchArgs?: string[];
  /**
   * Options for Playwright's `browser.newContext()`, such as `viewport` or
   * `locale`. A `--force-device-scale-factor=<N>` flag in `launchArgs`, with N
   * greater than 0, sets a default that keeps that scale. With Vitest 5 and
   * later the default is `deviceScaleFactor: N`, because Vitest 5 sets a page
   * size that resets the scale to 1. With Vitest 4, or when the installed
   * Vitest version is unknown, the default is `viewport: null`. Neither default
   * applies when this object sets `viewport`, `deviceScaleFactor` or
   * `isMobile`.
   */
  contextOptions?: Record<string, unknown>;
  /**
   * Extra Vite `optimizeDeps` entries for the Storybook browser project.
   * Installed shadcn component packages in `package.json` are included by
   * default unless listed in `exclude`.
   */
  optimizeDeps?: {
    include?: string[];
    exclude?: string[];
  };
}

/**
 * Returns a ready-to-use Vitest test.projects entry for Storybook 11 browser
 * tests (detects @tailwindcss/vite vs PostCSS automatically). When Storybook is
 * for another framework than React, the project extends the Vite config of the
 * app, and gets its plugins and CSS options from there. `design-kit review` runs it with a variable that sets the size, the theme and the stories.
 */
export function createStorybookTestProject(
  options: StorybookTestProjectOptions,
): Record<string, unknown> {
  const {
    configDir = ".storybook",
    alias = {},
    plugins = [],
    launchArgs = [],
  } = options;
  const root = resolve(options.rootDir);
  const run = readStoryRun(process.env[STORY_RUN_VARIABLE]);

  // Packages load from the app, not from Design-Kit. Under pnpm, Design-Kit
  // cannot resolve packages that it does not declare.
  const app = createRequire(join(root, "package.json"));
  const locate = (specifier: string): string | undefined => {
    try {
      return app.resolve(specifier);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") {
        return undefined;
      }
      throw error;
    }
  };
  const locateRequired = (specifier: string): string => {
    const file = locate(specifier);
    if (file) return file;
    throw new Error(
      `createStorybookTestProject needs "${specifier}", which is not installed in ${root}. Run "${formatDesignKitCommand(root, "init")}".`,
    );
  };

  const extended = findExtendedViteConfig(root);
  const react = extended ? undefined : locate("@vitejs/plugin-react");
  const tailwind = extended ? undefined : locate("@tailwindcss/vite");
  const storybook = locateRequired("@storybook/addon-vitest/vitest-plugin");
  // Vitest reads the provider synchronously, so it cannot come from import().
  const { playwright } = app(
    locateRequired("@vitest/browser-playwright"),
  ) as typeof BrowserPlaywright;

  const optimizeDeps = resolveOptimizeDeps(root, locate, options.optimizeDeps);
  const contextOptions = resolveContextOptions(
    launchArgs,
    readVitestMajor(locate),
    options.contextOptions,
  );

  return {
    extends: extended ?? false,
    root,
    plugins: [
      ...(react ? [loadPlugin(react)] : []),
      ...(tailwind ? [loadPlugin(tailwind)] : []),
      ...plugins,
      loadPlugin(storybook, {
        configDir: resolve(root, configDir),
        ...(run && storybookOptionsOf(run)),
      }),
      ...(run ? [storyRunPlugin(run)] : []),
    ],
    resolve: { alias: Object.entries(alias).map(toViteAlias) },
    ...(optimizeDeps && { optimizeDeps }),
    test: {
      name: "storybook",
      ...(run && testOptionsOf(run)),
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({
          // A new array, because the provider adds its own flags to it.
          ...(launchArgs.length > 0 && {
            launchOptions: { args: normalizeLaunchArgs(launchArgs) },
          }),
          ...(contextOptions && { contextOptions }),
        }),
        instances: [{ browser: "chromium" }],
      },
    },
  };
}

const SCALE_FLAG = "--force-device-scale-factor";

/**
 * Joins `--force-device-scale-factor` and the value after it into one
 * `--force-device-scale-factor=<value>` item. Chromium reads a separate value
 * as a page to open, and Playwright then refuses to launch. A next item that
 * starts with `-` is another flag, so it stays separate. Returns a new array.
 */
function normalizeLaunchArgs(launchArgs: readonly string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < launchArgs.length; i++) {
    const arg = launchArgs[i]!;
    const next = launchArgs[i + 1];
    if (arg === SCALE_FLAG && next !== undefined && !next.startsWith("-")) {
      args.push(`${SCALE_FLAG}=${next}`);
      i++;
    } else {
      args.push(arg);
    }
  }
  return args;
}

/**
 * Returns the major version of the Vitest that the app installs, or undefined
 * when the app has none or its package.json has no readable version.
 */
function readVitestMajor(
  locate: (specifier: string) => string | undefined,
): number | undefined {
  try {
    const file = locate("vitest/package.json");
    if (!file) return undefined;
    const manifest = JSON.parse(readFileSync(file, "utf8")) as {
      version?: unknown;
    };
    const match =
      typeof manifest.version === "string"
        ? /^v?(\d+)\./.exec(manifest.version.trim())
        : null;
    return match ? Number(match[1]) : undefined;
  } catch {
    // Missing, not exported, or not JSON.
    return undefined;
  }
}

/**
 * Returns the scale of the last `--force-device-scale-factor` flag whose value
 * is a number greater than 0. The value may follow `=` or be the next item.
 */
function readScaleFactor(launchArgs: readonly string[]): number | undefined {
  let factor: number | undefined;
  launchArgs.forEach((arg, i) => {
    let value: string | undefined;
    if (arg.startsWith(`${SCALE_FLAG}=`)) {
      value = arg.slice(SCALE_FLAG.length + 1);
    } else if (arg === SCALE_FLAG) {
      value = launchArgs[i + 1];
    }
    if (value === undefined || value.trim() === "") return;
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) factor = parsed;
  });
  return factor;
}

/**
 * Playwright gives each page a viewport with a scale of 1, which overrides the
 * scale flag of Chromium. A `null` viewport keeps the scale of the browser until
 * something sets a page size. Vitest 5 sets one before each test file, and
 * Vitest 4 does not, so Vitest 5 needs `deviceScaleFactor` instead. Playwright
 * rejects `null` together with `deviceScaleFactor` or `isMobile`, so the caller's
 * own `viewport`, `deviceScaleFactor` or `isMobile` turns the default off.
 */
function resolveContextOptions(
  launchArgs: readonly string[],
  vitestMajor: number | undefined,
  contextOptions: Record<string, unknown> = {},
): Record<string, unknown> | undefined {
  const factor = readScaleFactor(launchArgs);
  const callerSetsScale = ["viewport", "deviceScaleFactor", "isMobile"].some(
    (key) => key in contextOptions,
  );
  const scaleDefault =
    factor === undefined || callerSetsScale
      ? {}
      : vitestMajor !== undefined && vitestMajor >= 5
        ? { deviceScaleFactor: factor }
        : { viewport: null };
  const resolved = { ...scaleDefault, ...contextOptions };
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Finds installed UI packages declared by the app and merges them with any
 * caller-supplied `optimizeDeps`. Returns undefined when nothing needs to be
 * configured.
 */
function resolveOptimizeDeps(
  root: string,
  locate: (specifier: string) => string | undefined,
  caller?: StorybookTestProjectOptions["optimizeDeps"],
): { include?: string[]; exclude?: string[] } | undefined {
  const exclude = [...new Set(caller?.exclude ?? [])];
  const excluded = new Set(exclude);
  const auto = declaredComponentPackages(root).filter(
    (name) => !excluded.has(name) && locate(name) !== undefined,
  );
  const include = [...new Set([...auto, ...(caller?.include ?? [])])].filter(
    (name) => !excluded.has(name),
  );
  if (include.length === 0 && exclude.length === 0) return undefined;
  return {
    ...(include.length > 0 && { include }),
    ...(exclude.length > 0 && { exclude }),
  };
}

function declaredComponentPackages(root: string): string[] {
  const manifestPath = join(root, "package.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const declared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]);
    const known = new Set<string>(COMPONENT_PACKAGES);
    return [...declared]
      .filter((name) => known.has(name) || name.startsWith("@radix-ui/react-"))
      .sort();
  } catch {
    return [];
  }
}

/** Calls the default export of a plugin module. Vite awaits the promise. */
function loadPlugin(file: string, options?: unknown): Promise<unknown> {
  const plugin = import(pathToFileURL(file).href).then(
    (module: { default: (options?: unknown) => unknown }) =>
      module.default(options),
  );
  // Vite still gets the error when it awaits the plugin. Without this handler,
  // Node would stop a run of only the unit project, which never awaits it.
  plugin.catch(() => {});
  return plugin;
}
