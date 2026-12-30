import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { readDesignKitConfig } from "../core/config";
import {
  isComponentType,
  listNames,
  LOADED_STORY,
  pickComponent,
  storyNameFor,
} from "../core/find-component";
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

  const withoutStory = new Set(
    [...ui.components, ...draft.components].filter(
      (file) =>
        !ui.stories.has(file) &&
        !draft.stories.has(file) &&
        !ui.unclear.has(file) &&
        !draft.unclear.has(file),
    ),
  );
  const exclude = [
    ...new Set(
      (options.exclude ?? storyCoverage?.exclude ?? []).map((entry) =>
        posix.normalize(entry.replaceAll("\\", "/")),
      ),
    ),
  ];
  // Excluded `ui` components that have a story.
  const unapproved = new Set(
    exclude.filter(
      (entry) => ui.components.has(entry) && !withoutStory.has(entry),
    ),
  );
  const inEffect = new Set(exclude.filter((entry) => withoutStory.has(entry)));
  /** Components whose story already has a failure of its own. */
  const reported = new Set<string>();

  for (const file of withoutStory) {
    if (inEffect.has(file)) continue;
    fail(
      file,
      "missing-story",
      `The component has no story. Add ${storyNameFor(file)} beside it.`,
    );
  }

  for (const [folder, expected] of [
    [ui, "agreed"],
    [draft, "proposed"],
  ] as const) {
    for (const [story, names] of folder.several) {
      for (const name of names) reported.add(name);
      fail(
        story,
        "several-components",
        `${names.map((name) => posix.basename(name)).join(" and ")} can both be the component of this story. Keep one of them, or give the other one another name.`,
      );
    }
    for (const [component, [file, other]] of folder.stories) {
      if (other !== undefined) {
        if (folder.components.has(component)) reported.add(component);
        fail(
          file,
          "duplicate-story",
          `${posix.basename(other)} is a story of the same component, so both stories would have the same Storybook ID. Keep only one of the two files.`,
        );
        continue;
      }
      const isUnapproved = unapproved.has(component);
      const status = readStatus(rootDir, file);
      if (typeof status === "object") {
        if (isUnapproved) reported.add(component);
        fail(file, status.rule, status.message);
      } else if (isUnapproved) {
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
    if (inEffect.has(entry) || reported.has(entry)) continue;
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

interface ComponentFolder {
  components: Set<string>;
  /** One story file or more, by the path of their component. */
  stories: Map<string, [string, ...string[]]>;
  /** By a story: the files that can all be its component. */
  several: Map<string, string[]>;
  /** The same files. */
  unclear: Set<string>;
}

/** Lists the components and their stories directly inside a folder. */
function readFolder(rootDir: string, folder: string): ComponentFolder {
  const names = listNames(join(rootDir, folder));
  const at = (name: string) => posix.join(folder, name);
  const components = new Set(names.filter(isComponentType).map(at));
  const stories: ComponentFolder["stories"] = new Map();
  const several: ComponentFolder["several"] = new Map();
  for (const name of names.filter((name) => LOADED_STORY.test(name))) {
    const stem = name.replace(LOADED_STORY, "");
    const found = pickComponent(names, stem);
    if (found.kind === "several") {
      several.set(at(name), found.names.map(at));
      continue;
    }
    const component = at(found.kind === "file" ? found.name : `${stem}.tsx`);
    if (found.kind === "file") components.add(component);
    const known = stories.get(component);
    if (known) known.push(at(name));
    else stories.set(component, [at(name)]);
  }
  const unclear = new Set([...several.values()].flat());
  return { components, stories, several, unclear };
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

function componentKey(file: string): string {
  return posix.parse(file).name.toLowerCase();
}
