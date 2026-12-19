import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { readDesignKitConfig } from "../core/config";
import { readMetaTags, StoryMetaError } from "./story-meta";

export interface StoryCoverageOptions {
  /** App directory that holds design-kit.json. */
  rootDir: string;
  /** Overrides storyCoverage.exclude. */
  exclude?: string[];
}

export interface StoryCoverageReport {
  components: number;
  excluded: string[];
  failures: { file: string; rule: string; message: string }[];
}

const STATUS_TAGS = ["open", "proposed", "agreed"] as const;
const STORY_SUFFIX = ".stories.tsx";

/**
 * Checks the story of every component directly inside the `ui` and `draft`
 * folders. Paths in the report are relative to `rootDir`. Throws only when
 * design-kit.json is missing or invalid.
 */
export function checkStoryCoverage(
  options: StoryCoverageOptions,
): StoryCoverageReport {
  const { rootDir } = options;
  const { paths, storyCoverage } = readDesignKitConfig(rootDir);
  const failures: StoryCoverageReport["failures"] = [];
  const fail = (file: string, rule: string, message: string) =>
    failures.push({ file, rule, message });

  const ui = readFolder(rootDir, paths.ui);
  const draft = readFolder(rootDir, paths.draft);
  if (!existsSync(join(rootDir, paths.ui))) {
    fail(
      posix.normalize(paths.ui),
      "missing-folder",
      "The folder does not exist. Check paths.ui in design-kit.json.",
    );
  }

  const stories = new Set([...ui.stories, ...draft.stories]);
  const withoutStory = new Set(
    [...ui.components, ...draft.components].filter(
      (file) => !stories.has(storyOf(file)),
    ),
  );
  const exclude = [
    ...new Set(
      (options.exclude ?? storyCoverage?.exclude ?? []).map((entry) =>
        posix.normalize(entry.replaceAll("\\", "/")),
      ),
    ),
  ];
  const excluded = exclude.filter((entry) => withoutStory.has(entry));

  for (const file of withoutStory) {
    if (excluded.includes(file)) continue;
    fail(
      file,
      "missing-story",
      `The component has no story. Add ${posix.basename(storyOf(file))} beside it.`,
    );
  }

  for (const [folder, expected] of [
    [ui, "agreed"],
    [draft, "proposed"],
  ] as const) {
    for (const file of folder.stories) {
      const problem = checkStatus(rootDir, file, expected);
      if (problem) fail(file, problem.rule, problem.message);
    }
  }

  // Storybook IDs are lowercase, so names that differ only in case collide.
  const uiFiles = new Map(
    [...ui.components].map((file) => [componentKey(file), file]),
  );
  for (const file of draft.components) {
    const approved = uiFiles.get(componentKey(file));
    if (!approved) continue;
    fail(
      file,
      "duplicate-name",
      `${approved} has the same component name, so both stories would have the same Storybook ID.`,
    );
  }

  for (const entry of exclude) {
    if (excluded.includes(entry)) continue;
    const isComponent = ui.components.has(entry) || draft.components.has(entry);
    fail(
      entry,
      "stale-exclude",
      `${
        isComponent
          ? "The component has a story now."
          : `No component in ${posix.normalize(paths.ui)} or ${posix.normalize(paths.draft)} has this path.`
      } Remove the entry from the story coverage exclude list.`,
    );
  }

  return {
    components: ui.components.size + draft.components.size,
    excluded,
    failures,
  };
}

/** Throws one error that lists every failure of `checkStoryCoverage`. */
export function assertStoryCoverage(
  options: StoryCoverageOptions,
): StoryCoverageReport {
  const report = checkStoryCoverage(options);
  const { failures } = report;
  if (failures.length > 0) {
    throw new Error(
      `Story coverage has ${failures.length} ${failures.length === 1 ? "failure" : "failures"}:\n${failures.map(({ file, rule, message }) => `  - ${file}: ${message} (${rule})`).join("\n")}`,
    );
  }
  return report;
}

/** Lists the `.tsx` files directly inside a folder. Tests are left out. */
function readFolder(
  rootDir: string,
  folder: string,
): { components: Set<string>; stories: Set<string> } {
  const components = new Set<string>();
  const stories = new Set<string>();
  const directory = join(rootDir, folder);
  if (!existsSync(directory)) return { components, stories };
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".tsx"))
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    if (/\.(test|spec)\.tsx$/.test(name)) continue;
    (name.endsWith(STORY_SUFFIX) ? stories : components).add(
      posix.join(folder, name),
    );
  }
  return { components, stories };
}

function checkStatus(
  rootDir: string,
  file: string,
  expected: (typeof STATUS_TAGS)[number],
): { rule: string; message: string } | undefined {
  let tags: Set<string>;
  try {
    tags = readMetaTags(readFileSync(join(rootDir, file), "utf8"), file);
  } catch (error) {
    if (!(error instanceof StoryMetaError)) throw error;
    return { rule: "unreadable-meta", message: error.message };
  }
  const found = STATUS_TAGS.filter((tag) => tags.has(tag));
  if (found.length !== 1) {
    return {
      rule: "status-count",
      message: `The story meta needs exactly one of the tags ${STATUS_TAGS.join(", ")}. It has ${found.length === 0 ? "none" : found.join(", ")}.`,
    };
  }
  if (found[0] !== expected) {
    return {
      rule: "wrong-status",
      message: `The story meta has the tag "${found[0]}". Stories in this folder need "${expected}".`,
    };
  }
  return undefined;
}

function storyOf(component: string): string {
  return component.replace(/\.tsx$/, STORY_SUFFIX);
}

function componentKey(file: string): string {
  return posix.basename(file, ".tsx").toLowerCase();
}
