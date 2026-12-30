import type { InlineConfig, Plugin, PluginOption } from "vite";
import { REVIEW_FILES, REVIEW_ORIGIN_VARIABLE } from "./review-settings";

/**
 * Vite finds these only when a story asks for them. It then replaces its files,
 * and a preview that is loading fails. These are the entries of an app with
 * React.
 */
export const REACT_ENTRIES: readonly string[] = [
  "@devdogsuga/design-kit/storybook",
  "@devdogsuga/design-kit/storybook/next-link",
  "@devdogsuga/design-kit/storybook/next-navigation",
];

export interface FilterPluginsOptions {
  /** More plugin names to remove. A string must match the whole name. */
  remove?: (string | RegExp)[];
  /**
   * Module aliases applied only in Storybook and story tests (for example, cloudflare:* or next/* stubs).
   * A key is a module name, and a value is a package import or an absolute path.
   * A key whose value is a file matches only that exact module name.
   */
  alias?: Record<string, string>;
}

/**
 * vinext needs the Cloudflare plugin, and its RSC plugin needs vinext. Storybook
 * builds only when all three are gone.
 */
const SERVER_PLUGIN = /^((vite-plugin-)?cloudflare|vinext|rsc|vite-rsc)(:|-|$)/;

/**
 * Flattens a Vite plugin list and removes the Cloudflare, vinext, and RSC
 * plugins. It removes nothing from a plain Vite project.
 */
export async function filterCloudflarePlugins(
  plugins: PluginOption[] | undefined,
  options: FilterPluginsOptions = {},
): Promise<Plugin[]> {
  const remove = [SERVER_PLUGIN, ...(options.remove ?? [])];
  const flat = await flattenPlugins(plugins);
  return flat.filter(
    ({ name }) =>
      !remove.some((rule) =>
        // `search` ignores `lastIndex`, so a pattern with the g flag works.
        typeof rule === "string" ? rule === name : name.search(rule) !== -1,
      ),
  );
}

/**
 * Returns a `viteFinal` function that filters the plugins, applies
 * `options.alias`, and keeps every other key. In a vinext app it also turns on
 * `resolve.tsconfigPaths`, unless the config sets it. `lateEntries` are the
 * entries of Design-Kit that a story can import.
 */
export function createStorybookViteConfig(
  options: FilterPluginsOptions = {},
  lateEntries: readonly string[] = REACT_ENTRIES,
): (config: InlineConfig) => Promise<InlineConfig> {
  return async (config) => {
    const all = await flattenPlugins(config.plugins);
    const plugins = await filterCloudflarePlugins(all, options);
    // vinext resolves the paths of tsconfig.json, such as `~/*`. Without it,
    // the dev server would not find what a component imports through them.
    const resolve = all.some(({ name }) => /^vinext(:|-|$)/.test(name))
      ? { resolve: { tsconfigPaths: true, ...config.resolve } }
      : {};
    if (options.alias) plugins.push(aliasPlugin(options.alias));
    // Story tests can start from the studio's Storybook.
    const isReview =
      Boolean(process.env[REVIEW_ORIGIN_VARIABLE]) && !process.env.VITEST;
    return {
      ...config,
      ...resolve,
      ...(isReview && reviewSettings(config, lateEntries)),
      plugins,
    };
  };
}

/** Vite's settings for the Storybook of `design-kit review`. */
function reviewSettings(
  { optimizeDeps, server }: InlineConfig,
  lateEntries: readonly string[],
): Pick<InlineConfig, "cacheDir" | "optimizeDeps" | "server"> {
  const watch = server?.watch;
  const ignored = watch?.ignored ?? [];
  return {
    // The app's own Storybook can run at the same time. The two have different
    // dependencies, and in one cache folder each would delete the other's files.
    cacheDir: "node_modules/.cache/design-kit-review",
    optimizeDeps: {
      ...optimizeDeps,
      include: [...(optimizeDeps?.include ?? []), ...lateEntries],
    },
    // Null turns the watcher off.
    ...(watch !== null && {
      server: {
        ...server,
        watch: {
          ...watch,
          ignored: [
            ...(Array.isArray(ignored) ? ignored : [ignored]),
            ...REVIEW_FILES,
          ],
        },
      },
    }),
  };
}

/**
 * Returns `alias` entries that replace `next/link` and `next/navigation` with
 * browser-safe stubs. Pass the same entries to `createStorybookMain` and to
 * `createStorybookTestProject`.
 */
export function createNextStorybookAliases() {
  return {
    "next/link": "@devdogsuga/design-kit/storybook/next-link",
    "next/navigation": "@devdogsuga/design-kit/storybook/next-navigation",
  };
}

async function flattenPlugins(option: PluginOption): Promise<Plugin[]> {
  const value = await option;
  if (!value) return [];
  if (!Array.isArray(value)) return [value];
  return (await Promise.all(value.map(flattenPlugins))).flat();
}

/** Vite merges these aliases in front of the ones in `resolve.alias`. */
function aliasPlugin(alias: Record<string, string>): Plugin {
  return {
    name: "design-kit:storybook-alias",
    config: () => ({
      resolve: { alias: Object.entries(alias).map(toViteAlias) },
    }),
  };
}

/**
 * A string key in Vite also matches longer paths, so `next` would redirect
 * `next/link` into `next.ts/link`. Any replacement ending in a file extension
 * (such as `.ts`, `.js`, `.css`, `.json`) matches only that exact module name.
 */
export function toViteAlias([find, replacement]: [string, string]) {
  if (!/\/[^/]+\.[a-z0-9]+$/i.test(replacement.replaceAll("\\", "/"))) {
    return { find, replacement };
  }
  const literal = find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { find: new RegExp(`^${literal}$`), replacement };
}
