/** Finds the file of a component, and the stories beside it, by their names. */
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

/** Story files that Storybook loads. */
export const LOADED_STORY = /\.stories\.[jt]sx?$/;
const STORY_ENDINGS = ["tsx", "ts", "jsx", "js"];

/** A file of these types is a component, also without a story. */
const COMPONENT_TYPES = [".tsx", ".jsx", ".vue", ".svelte", ".astro"];
const SCRIPT_TYPES = [".ts", ".js"];

/**
 * Styles, data, images, fonts, media and documents. Such a file is never a
 * component, and it imports nothing that an item depends on.
 */
const PLAIN_FILE = new RegExp(
  `\\.(?:${[
    "css|scss|sass|less|styl|stylus|pcss|postcss",
    "json|jsonc|json5|jsonl|ya?ml|toml|csv|tsv|txt|xml|graphqls?|gql|sql|po",
    "png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|heic|psd",
    "woff2?|ttf|otf|eot",
    "mp[34]|webm|mov|wav|ogg|m4a|aac|flac|vtt",
    "mdx?|pdf|html?",
    "map|snap|lock|log|bak|orig|zip|gz|wasm|bin",
  ].join("|")})$`,
  "i",
);

/**
 * Languages whose files can import others, and that no reader of Design-Kit
 * knows. The list of `PLAIN_FILE` cannot be complete, so a type that is in none
 * of the two is a source file only when it is the component of a story.
 */
const FOREIGN_SOURCE =
  /\.(?:dart|swift|kts?|java|scala|groovy|mm?|hh?|hpp|cc|cpp|cxx|cs|fs|vb|xaml|razor|cshtml|vbhtml|go|rs|py|rb|php|erb|haml|slim|hbs|handlebars|mustache|twig|liquid|njk|jinja2?|pug|jade|ejs|eta|marko|riot|imba|elm|purs|resi?|mli?|hs|cljs?|cljc|exs?|heex|leex|eex|lua|civet|coffee|ls|gjs|gts)$/i;

export const isPlainFile = (file: string): boolean => PLAIN_FILE.test(file);
export const isForeignSource = (file: string): boolean =>
  FOREIGN_SOURCE.test(file);

/** Two files of the same rank are "several", and nobody chooses between them. */
export type FoundComponent =
  | { kind: "file"; name: string }
  | { kind: "several"; names: string[] }
  | { kind: "none" };

/**
 * The component `stem` among the file names of one folder. A type of the list
 * comes first, then `.ts` and `.js`, then any other type. A file that is not of
 * the list is a component only with a story of its name, because it can be a
 * helper.
 */
export function pickComponent(
  names: readonly string[],
  stem: string,
): FoundComponent {
  const own = names.filter(
    (name) => isCandidate(name) && basename(name, extname(name)) === stem,
  );
  const hasStory = names.some(
    (name) =>
      LOADED_STORY.test(name) && name.replace(LOADED_STORY, "") === stem,
  );
  for (const rank of hasStory ? [0, 1, 2] : [0]) {
    const [name, ...others] = own.filter((name) => rankOf(name) === rank);
    if (name === undefined) continue;
    return others.length === 0
      ? { kind: "file", name }
      : { kind: "several", names: [name, ...others].sort() };
  }
  return { kind: "none" };
}

/** `pickComponent` for a folder on the disk. */
export function findComponent(folder: string, stem: string): FoundComponent {
  return pickComponent(listNames(folder), stem);
}

/**
 * The path of the component. With several files it is the first one, for a
 * message that names it. Without any it is the path that a new one gets.
 */
export function componentPath(folder: string, stem: string): string {
  const found = findComponent(folder, stem);
  return join(
    folder,
    found.kind === "file"
      ? found.name
      : found.kind === "several"
        ? found.names[0]!
        : `${stem}.tsx`,
  );
}

/** True for a file that is a component with or without a story. */
export const isComponentType = (name: string): boolean =>
  isCandidate(name) && rankOf(name) === 0;

/** The file names of a folder, sorted. Empty for a folder that is not there. */
export function listNames(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Lists the stories that exist beside a component, given the path of the
 * component or of one of its stories. `.stories.tsx` comes first. Storybook
 * gives all of them the same ID, so a component may have only one.
 */
export function findStories(file: string): string[] {
  const name = basename(file);
  const stem = LOADED_STORY.test(name)
    ? name.replace(LOADED_STORY, "")
    : basename(name, extname(name));
  return STORY_ENDINGS.map((ending) =>
    join(dirname(file), `${stem}.stories.${ending}`),
  ).filter((story) => existsSync(story));
}

/** The name for a new story of a component. */
export function storyNameFor(component: string): string {
  const type = extname(component);
  const ending = type === ".tsx" ? "tsx" : type === ".jsx" ? "jsx" : "ts";
  return `${basename(component, type)}.stories.${ending}`;
}

/** False for tests, stories, type declarations and plain files. */
const isCandidate = (name: string): boolean =>
  /^[^.].*\.[^.]+$/.test(name) &&
  !/\.(?:test|spec|stories|d)\.[^.]+$/.test(name) &&
  !isPlainFile(name);

function rankOf(name: string): 0 | 1 | 2 {
  const type = extname(name);
  if (COMPONENT_TYPES.includes(type)) return 0;
  return SCRIPT_TYPES.includes(type) ? 1 : 2;
}
