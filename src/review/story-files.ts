/** The stories of an app without Storybook, for `doctor` and `promote`. */
import { readdirSync } from "node:fs";
import { join, posix } from "node:path";
import type { DesignKitConfig } from "../core/config";
import { createSourceReader, type ItemSources } from "./sources";

const FOLDERS_WITHOUT_STORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "storybook-static",
]);

/** Paths relative to the app directory, with forward slashes. */
export function listStoryFiles(appDir: string): string[] {
  const files: string[] = [];
  const visit = (folder: string) => {
    for (const entry of readdirSync(join(appDir, folder), {
      withFileTypes: true,
    })) {
      const path = posix.join(folder, entry.name);
      if (entry.isFile()) {
        if (/\.stories\.[cm]?[jt]sx?$/.test(entry.name)) files.push(path);
      } else if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !FOLDERS_WITHOUT_STORIES.has(entry.name)
      ) {
        visit(path);
      }
    }
  };
  visit("");
  return files;
}

/**
 * The files behind each story now, by the path of the story. It reads every
 * story of the app, because who owns a file depends on all of them. `others` are
 * pages in MDX, which `listStoryFiles` leaves out.
 */
export function readStorySources(
  appDir: string,
  config: DesignKitConfig,
  others: readonly string[] = [],
): Promise<Record<string, ItemSources>> {
  return createSourceReader({ appDir, config }).read(
    [...new Set([...listStoryFiles(appDir), ...others])].map((file) => ({
      id: file,
      file,
      kind: file.endsWith(".mdx") ? "docs" : "component",
    })),
  );
}
