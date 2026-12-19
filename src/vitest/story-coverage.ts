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
  /**
   * Entries of the exclude list that are in effect: a component without a
   * story, or a `ui` component whose story is still `proposed` or `open`.
   */
  excluded: string[];
  failures: { file: string; rule: string; message: string }[];
}

const STATUS_TAGS = ["open", "proposed", "agreed"] as const;
type StatusTag = (typeof STATUS_TAGS)[number];
const STORY_SUFFIX = ".stories.tsx";

/**
 * Checks the story of every component directly inside the `ui` and `draft`
 * folders. An excluded `ui` component is one that nobody has approved yet, so
 * it may have no story, or a `proposed` or `open` one. Paths in the report are
 * relative to `rootDir`. Throws only when design-kit.json is missing or invalid.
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
  // Excluded `ui` components that have a story, by the path of that story.
  const unapproved = new Map(
    exclude
      .filter((entry) => ui.components.has(entry) && !withoutStory.has(entry))
      .map((entry) => [storyOf(entry), entry]),
  );
  const inEffect = new Set(exclude.filter((entry) => withoutStory.has(entry)));
  /** Entries whose story already has a failure of its own. */
  const unreadable = new Set<string>();

  for (const file of withoutStory) {
    if (inEffect.has(file)) continue;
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
      const component = unapproved.get(file);
      const status = readStatus(rootDir, file);
      if (typeof status === "object") {
        if (component) unreadable.add(component);
        fail(file, status.rule, status.message);
      } else if (component) {
        // An agreed story makes the entry stale, which is reported below.
        if (status !== "agreed") inEffect.add(component);
      } else if (status !== expected) {
        fail(
          file,
          "wrong-status",
          `The story meta has the tag "${status}". Stories in this folder need "${expected}".`,
        );
      }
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
    if (inEffect.has(entry) || unreadable.has(entry)) continue;
    fail(
      entry,
      "stale-exclude",
      `${
        ui.components.has(entry)
          ? "The component is agreed now."
          : draft.components.has(entry)
            ? "The component has a story now."
            : `No component in ${posix.normalize(paths.ui)} or ${posix.normalize(paths.draft)} has this path.`
      } Remove the entry from the story coverage exclude list.`,
    );
  }

  return {
    components: ui.components.size + draft.components.size,
    excluded: exclude.filter((entry) => inEffect.has(entry)),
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

/** Returns the only status tag of a story, or why it has none. */
function readStatus(
  rootDir: string,
  file: string,
): StatusTag | { rule: string; message: string } {
  let tags: Set<string>;
  try {
    tags = readMetaTags(readFileSync(join(rootDir, file), "utf8"), file);
  } catch (error) {
    if (!(error instanceof StoryMetaError)) throw error;
    return { rule: "unreadable-meta", message: error.message };
  }
  const found = STATUS_TAGS.filter((tag) => tags.has(tag));
  const [status, ...others] = found;
  if (!status || others.length > 0) {
    return {
      rule: "status-count",
      message: `The story meta needs exactly one of the tags ${STATUS_TAGS.join(", ")}. It has ${found.length === 0 ? "none" : found.join(", ")}.`,
    };
  }
  return status;
}

function storyOf(component: string): string {
  return component.replace(/\.tsx$/, STORY_SUFFIX);
}

function componentKey(file: string): string {
  return posix.basename(file, ".tsx").toLowerCase();
}
