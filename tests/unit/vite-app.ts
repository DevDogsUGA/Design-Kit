/** Writes small apps, and asks the installed Vite about them. */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  build,
  createServer,
  defaultClientConditions,
  type InlineConfig,
  type Plugin,
} from "vite";
import { vi } from "vitest";
import { DEFAULT_PATHS, type DesignKitConfig } from "../../src/core/config";
import { toPosixPath } from "../../src/core/stories";
import { createSourceReader } from "../../src/review/sources";

/** By path from the app folder. */
export type AppFiles = Record<string, string>;

export const APP_CONFIG: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.6.0",
  framework: "vite",
  paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
};

const folders: string[] = [];

export function removeApps(): void {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
}

export function writeApp(files: AppFiles): string {
  // Vite gives real paths.
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-vite-")),
  );
  folders.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

export const pathIn = (dir: string, file: string): string =>
  toPosixPath(relative(dir, file));

/** Who runs Vite: the app itself, or its Storybook. */
export type Runner = "app" | "storybook";

const optionsFor = (root: string, runner: Runner): InlineConfig => ({
  root,
  configFile: false,
  logLevel: "silent",
  resolve: {
    tsconfigPaths: true,
    // As in @storybook/builder-vite.
    ...(runner === "storybook" && {
      conditions: ["storybook", "stories", "test", ...defaultClientConditions],
    }),
  },
});

/** Vite takes the mode from here, and Vitest sets it to "test". */
async function withMode<Result>(
  mode: "development" | "production",
  run: () => Promise<Result>,
): Promise<Result> {
  vi.stubEnv("NODE_ENV", mode);
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

const buildWith = (
  dir: string,
  runner: Runner,
  entries: readonly string[],
  plugin: Plugin,
) =>
  withMode("production", () =>
    build({
      ...optionsFor(dir, runner),
      plugins: [plugin],
      build: {
        write: false,
        minify: false,
        rolldownOptions: {
          input: entries.map((path) => join(dir, path)),
          // Otherwise a file that nobody takes a value from could go.
          treeshake: false,
        },
      },
    }),
  );

/**
 * The files that a build of Storybook loads for each entry, without the entry. A
 * file that only runs is there too.
 */
export async function filesInBuild(
  dir: string,
  entries: readonly string[],
): Promise<Record<string, string[]>> {
  const loaded: Record<string, string[]> = {};
  await buildWith(dir, "storybook", entries, {
    name: "files-in-build",
    buildEnd() {
      for (const path of entries) {
        const found = new Set([toPosixPath(join(dir, path))]);
        // A set also visits what the loop adds.
        for (const file of found)
          for (const next of this.getModuleInfo(file)?.importedIds ?? [])
            found.add(next);
        loaded[path] = [...found]
          .map((file) => pathIn(dir, file))
          .filter((file) => file !== path)
          .sort();
      }
    },
  });
  return loaded;
}

/** The files that the review counts for each item, without the item's own. */
export async function filesInReview(
  dir: string,
  entries: readonly string[],
): Promise<Record<string, string[]>> {
  const sources = await createSourceReader({
    appDir: dir,
    config: APP_CONFIG,
  }).read(entries.map((file) => ({ id: file, kind: "component", file })));
  return Object.fromEntries(
    entries.map((path) => [
      path,
      Object.keys(sources[path]!.files)
        .filter((file) => file !== path)
        .sort(),
    ]),
  );
}

/**
 * Where an import in `from` leads in both modes. Null when Vite finds no file, or
 * stops with an error because no entry of `imports` matches.
 */
export async function resolveInVite(
  dir: string,
  specifier: string,
  from: string,
  runner: Runner,
): Promise<{ inBuild: string | null; inServer: string | null }> {
  const importer = join(dir, from);
  const pathOf = (answer: Promise<{ id: string } | null>) =>
    answer.then(
      (found) => found && pathIn(dir, found.id),
      () => null,
    );
  let inBuild: string | null = null;
  await buildWith(dir, runner, [from], {
    name: "resolve-in-vite",
    async buildStart() {
      inBuild = await pathOf(this.resolve(specifier, importer));
    },
  });
  const inServer = await withMode("development", async () => {
    const server = await createServer({
      ...optionsFor(dir, runner),
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const { client } = server.environments;
      return await pathOf(
        client.pluginContainer.resolveId(specifier, importer),
      );
    } finally {
      await server.close();
    }
  });
  return { inBuild, inServer };
}
