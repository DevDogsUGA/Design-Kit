import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as BrowserPlaywright from "@vitest/browser-playwright";

export interface StorybookTestProjectOptions {
  rootDir: string;
  configDir?: string;
  alias?: Record<string, string>;
  plugins?: unknown[];
}

/** Returns a ready-to-use Vitest test.projects entry for Storybook 11 browser tests (detects @tailwindcss/vite vs PostCSS automatically). */
export function createStorybookTestProject(
  options: StorybookTestProjectOptions,
): Record<string, unknown> {
  const { configDir = ".storybook", alias = {}, plugins = [] } = options;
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
    test: {
      name: "storybook",
      browser: {
        enabled: true,
        headless: true,
        provider: playwright(),
        instances: [{ browser: "chromium" }],
      },
    },
  };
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

/**
 * A string key in Vite also matches longer paths, so `cn` would redirect
 * `cn/engine` into `cn.ts/engine`. A key that points at a file matches exactly.
 */
function toViteAlias([find, replacement]: [string, string]) {
  if (!/^\.[cm]?[jt]sx?$/.test(extname(replacement))) {
    return { find, replacement };
  }
  const literal = find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { find: new RegExp(`^${literal}$`), replacement };
}
