/** The example stories for the components of shadcn. */
import { isBuiltin } from "node:module";
import type { StoryBase } from "../../core/bases";
import {
  applyTextEdits,
  moduleSpecifiers,
  setStoryStatus,
  type TextEdit,
} from "../../core/stories";
import {
  LUCIDE_REACT_VERSION,
  STORY_REGISTRY,
  storyRegistryUrl,
} from "../../core/upstream";

const PREVIEW_IMPORT = "#.storybook/preview";
const DOWNLOAD_TIMEOUT_MS = 15_000;

export interface RegistryStory {
  content: string;
  dependencies: string[];
  devDependencies: string[];
  registryDependencies: string[];
  sourceUrl: string;
}

export type RegistryStoryResult =
  | { status: "found"; story: RegistryStory }
  /** The registry has no story for this component. */
  | { status: "missing" }
  | { status: "failed"; reason: string };

/**
 * Downloads the story of a shadcn component from the pinned registry commit,
 * and reports why there is none. It never throws.
 */
export async function loadRegistryStory(
  component: string,
  fetchImpl: typeof fetch = fetch,
  base: StoryBase = "radix",
): Promise<RegistryStoryResult> {
  const sourceUrl = storyRegistryUrl(component, base);
  let item: unknown;
  try {
    const response = await fetchImpl(sourceUrl, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (response.status === 404) return { status: "missing" };
    if (!response.ok) {
      return {
        status: "failed",
        reason: `${sourceUrl} returned HTTP ${response.status}.`,
      };
    }
    item = await response.json();
  } catch (error) {
    return {
      status: "failed",
      reason: `${sourceUrl} did not load. ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const data = (item ?? {}) as Record<string, unknown>;
  const files = Array.isArray(data.files)
    ? (data.files as ({ target?: unknown; content?: unknown } | null)[])
    : [];
  const file = files.find(
    (entry) =>
      entry?.target === `@ui/${component}.stories.tsx` ||
      entry?.target === `${component}.stories.tsx`,
  );
  if (typeof file?.content !== "string") {
    return {
      status: "failed",
      reason: `${sourceUrl} has no file with the target @ui/${component}.stories.tsx.`,
    };
  }
  return {
    status: "found",
    story: {
      content: file.content,
      dependencies: strings(data.dependencies),
      devDependencies: strings(data.devDependencies),
      registryDependencies: strings(data.registryDependencies),
      sourceUrl,
    },
  };
}

/** Like `loadRegistryStory`, but returns null when there is no story to use. */
export async function fetchRegistryStory(
  component: string,
  fetchImpl?: typeof fetch,
): Promise<RegistryStory | null> {
  const result = await loadRegistryStory(component, fetchImpl);
  return result.status === "found" ? result.story : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

// Story dependencies

/** Names of the base components that a registry story imports, sorted. */
export function storyComponentImports(content: string): string[] {
  const names = moduleSpecifiers(content, "story.tsx").flatMap(
    ({ text }) => registryComponentName(text) ?? [],
  );
  return [...new Set(names)].sort();
}

/** Components that the story imports and that `available` lacks. */
export function missingStoryDeps(
  content: string,
  available: Iterable<string>,
): string[] {
  const present = new Set(available);
  return storyComponentImports(content).filter((name) => !present.has(name));
}

/** Matches `@/components/ui/<x>`, `~/components/ui/<x>`, and `./<x>`. */
function registryComponentName(specifier: string): string | null {
  return (
    /^(?:[@~]\/components\/ui\/|\.\/)([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(
      specifier,
    )?.[1] ?? null
  );
}

/** `init` installs these, so a story never adds them. */
const KIT_PACKAGES = /^(react|react-dom|storybook|@storybook\/.+|cn)$/;
const PACKAGE_SPEC =
  /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@[\w.^~*+-]+)?$/i;

/**
 * Lists the npm packages that a story needs and package.json lacks, in the
 * form that a package manager accepts. `lucide-react` gets the pinned version.
 */
export function missingStoryPackages(
  story: Pick<RegistryStory, "content" | "dependencies" | "devDependencies">,
  packageJson: unknown,
): string[] {
  const manifest = (packageJson ?? {}) as Record<string, unknown>;
  const installed = new Set(
    [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ].flatMap((key) => Object.keys((manifest[key] as object | null) ?? {})),
  );

  const needed = new Map<string, string>();
  const add = (spec: string) => {
    // The registry is a download, so nothing else reaches the command line.
    const name = PACKAGE_SPEC.exec(spec)?.[1];
    if (!name || name.startsWith("-") || needed.has(name)) return;
    if (installed.has(name) || KIT_PACKAGES.test(name)) return;
    needed.set(
      name,
      name === "lucide-react" ? `${name}@${LUCIDE_REACT_VERSION}` : spec,
    );
  };
  for (const spec of [...story.dependencies, ...story.devDependencies]) {
    add(spec);
  }
  for (const { text } of moduleSpecifiers(story.content, "story.tsx")) {
    if (/^([.#~/]|@\/)/.test(text) || isBuiltin(text)) continue;
    add(
      text
        .split("/")
        .slice(0, text.startsWith("@") ? 2 : 1)
        .join("/"),
    );
  }
  return [...needed.values()].sort();
}

// Story edits

export interface TransformStoryOptions {
  /** Written to the first line. No comment is added when this is missing. */
  sourceUrl?: string;
  /** Returns the import path for a base component. */
  resolveComponent: (name: string) => string;
}

/**
 * Turns a registry story into a draft story. Throws `StoryMetaError` when the
 * meta has no literal tags to edit.
 */
export function transformRegistryStory(
  content: string,
  options: TransformStoryOptions,
): string {
  const edits: TextEdit[] = [];
  for (const { text, start, end } of moduleSpecifiers(content, "story.tsx")) {
    const name = registryComponentName(text);
    const next = /^[@~]\/\.storybook\/preview$/.test(text)
      ? PREVIEW_IMPORT
      : name
        ? options.resolveComponent(name)
        : text;
    if (next !== text) edits.push({ start, end, text: next });
  }
  const story = setStoryStatus(applyTextEdits(content, edits), "proposed");
  return options.sourceUrl
    ? `// Source: ${options.sourceUrl} (${STORY_REGISTRY.license})\n${story}`
    : story;
}
