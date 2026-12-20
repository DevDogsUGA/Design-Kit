import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as BrowserPlaywright from "@vitest/browser-playwright";
import { toViteAlias } from "../storybook/vite";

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
   * `locale`. With a `--force-device-scale-factor` flag in `launchArgs`, the
   * default for `viewport` is `null`. Vitest 4 then renders at that scale.
   * Vitest 5 resets the scale to 1, so set `deviceScaleFactor` here instead.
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

/** Returns a ready-to-use Vitest test.projects entry for Storybook 11 browser tests (detects @tailwindcss/vite vs PostCSS automatically). */
export function createStorybookTestProject(
  options: StorybookTestProjectOptions,
): Record<string, unknown> {
  const {
    configDir = ".storybook",
    alias = {},
    plugins = [],
    launchArgs = [],
  } = options;
  const contextOptions = resolveContextOptions(
    launchArgs,
    options.contextOptions,
  );
  const root = resolve(options.rootDir);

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
      `createStorybookTestProject needs "${specifier}", which is not installed in ${root}. Run "npx --no design-kit init".`,
    );
  };

  const react = locate("@vitejs/plugin-react");
  const tailwind = locate("@tailwindcss/vite");
  const storybook = locateRequired("@storybook/addon-vitest/vitest-plugin");
  // Vitest reads the provider synchronously, so it cannot come from import().
  const { playwright } = app(
    locateRequired("@vitest/browser-playwright"),
  ) as typeof BrowserPlaywright;

  const optimizeDeps = resolveOptimizeDeps(root, locate, options.optimizeDeps);

  return {
    extends: false,
    root,
    plugins: [
      ...(react ? [loadPlugin(react)] : []),
      ...(tailwind ? [loadPlugin(tailwind)] : []),
      ...plugins,
      loadPlugin(storybook, { configDir: resolve(root, configDir) }),
    ],
    resolve: { alias: Object.entries(alias).map(toViteAlias) },
    ...(optimizeDeps && { optimizeDeps }),
    test: {
      name: "storybook",
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({
          // A copy, because the provider adds its own flags to the array.
          ...(launchArgs.length > 0 && {
            launchOptions: { args: [...launchArgs] },
          }),
          ...(contextOptions && { contextOptions }),
        }),
        instances: [{ browser: "chromium" }],
      },
    },
  };
}

/**
 * Playwright gives each page a viewport with a scale of 1, which overrides the
 * scale flag of Chromium. A `null` viewport keeps the scale of the browser until
 * something sets a page size. Vitest 5 sets one before each test file, and
 * Vitest 4 does not. Playwright rejects `null` together with
 * `deviceScaleFactor` or `isMobile`.
 */
function resolveContextOptions(
  launchArgs: readonly string[],
  contextOptions: Record<string, unknown> = {},
): Record<string, unknown> | undefined {
  const keepsBrowserScale =
    launchArgs.some((arg) => /^--force-device-scale-factor(=|$)/.test(arg)) &&
    !["viewport", "deviceScaleFactor", "isMobile"].some(
      (key) => key in contextOptions,
    );
  const resolved = {
    ...(keepsBrowserScale && { viewport: null }),
    ...contextOptions,
  };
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
